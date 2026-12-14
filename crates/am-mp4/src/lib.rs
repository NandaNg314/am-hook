//! ISOBMFF 处理：按 box 树精确定位（不做字节扫描），所有改写都保持字节长度不变，
//! 保证 HTTP Range 偏移与上游完全一致。

use std::collections::HashMap;
use std::ops::Range;
use std::sync::OnceLock;

use aes::cipher::{BlockDecrypt, KeyInit};
use aes::Aes128;

mod alac;
pub use alac::{alac_track, repair_alac_fragment, AlacTrack};

pub use temari::rounds::Template;
pub use temari::template::template_from_json;
use temari::rounds::{decrypt_ranges_in_place, decrypt_ranges_par};
use temari::template::parse_flat_json;

/// 轨道解密密钥：同时兼容 wrapper-lite 的 Temari 白盒模板与 Hiro 的明文 AES-128 Key + IV。
#[derive(Clone)]
pub enum DecryptKey {
    /// wrapper-lite 返回的 FairPlay 白盒模板（R1→R2→R3→CBC）
    Template(Box<Template>),
    /// Hiro 返回的明文 AES-128 Key + 16 字节 IV（per-sample AES-128-CBC）
    Aes128Cbc { key: [u8; 16], iv: [u8; 16] },
}

/// 每条轨道第一个 fragment 使用的固定 key
pub const FIXED_KEY_URI: &str = "skd://itunes.apple.com/P000000000/s1/e1";
pub const FIXED_TEMPLATE_JSON: &str = include_str!("fixed_template.json");

/// 内嵌的固定 key 解密模板（首次调用时解析）
pub fn fixed_template() -> &'static Template {
    static FIXED: OnceLock<Template> = OnceLock::new();
    FIXED.get_or_init(|| template_from_json(FIXED_TEMPLATE_JSON).expect("embedded fixed template must parse"))
}

/// 内嵌固定 key 的统一 [`DecryptKey`] 视图（供服务端与 wasm 共用）
pub fn fixed_key() -> &'static DecryptKey {
    static FIXED_KEY: OnceLock<DecryptKey> = OnceLock::new();
    FIXED_KEY.get_or_init(|| DecryptKey::Template(Box::new(fixed_template().clone())))
}

/// 双模解析 `/key` 接口返回的 `data` JSON：
/// - 含 `ctx` 与 `state` 字段：按旧版 wrapper-lite Temari 模板解析；
/// - 含 `key` 与 `iv` 字段：按 Hiro 明文 AES-128-CBC 解析（支持 32 位 hex 或 16 字节 base64）。
pub fn key_from_json(json: &str) -> Result<DecryptKey, String> {
    let mut map: HashMap<String, String> = HashMap::new();
    for (k, v) in parse_flat_json(json) {
        map.insert(k, v);
    }
    if map.contains_key("ctx") && map.contains_key("state") {
        return template_from_json(json).map(|t| DecryptKey::Template(Box::new(t)));
    }
    if let (Some(raw_key), Some(raw_iv)) = (map.get("key"), map.get("iv")) {
        if let Some(fmt) = map.get("format") {
            let fmt_trimmed = fmt.trim();
            if !fmt_trimmed.is_empty() && !fmt_trimmed.eq_ignore_ascii_case("aes-128-cbc") {
                return Err(format!("Unsupported key format: {fmt_trimmed}"));
            }
        }
        let key = decode_16_bytes(raw_key, "key")?;
        let iv = decode_16_bytes(raw_iv, "iv")?;
        return Ok(DecryptKey::Aes128Cbc { key, iv });
    }
    Err("Key JSON missing either Temari (ctx/state) or AES-128-CBC (key/iv) fields".into())
}

fn decode_16_bytes(raw: &str, field: &str) -> Result<[u8; 16], String> {
    let trimmed = raw.trim();
    let hex_body = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")).unwrap_or(trimmed);
    if hex_body.len() == 32 && hex_body.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut out = [0u8; 16];
        for (i, chunk) in hex_body.as_bytes().chunks_exact(2).enumerate() {
            let hi = hex_nibble(chunk[0]).ok_or_else(|| format!("Invalid hex in {field}"))?;
            let lo = hex_nibble(chunk[1]).ok_or_else(|| format!("Invalid hex in {field}"))?;
            out[i] = (hi << 4) | lo;
        }
        return Ok(out);
    }
    let decoded = decode_base64_strict(trimmed).map_err(|e| format!("Invalid {field} encoding: {e}"))?;
    if decoded.len() != 16 {
        return Err(format!("{field} must decode to 16 bytes, got {}", decoded.len()));
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&decoded);
    Ok(out)
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_base64_strict(input: &str) -> Result<Vec<u8>, &'static str> {
    let bytes: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.is_empty() {
        return Err("empty value");
    }
    let trimmed_len = bytes.iter().rposition(|&b| b != b'=').map_or(0, |i| i + 1);
    let pad = bytes.len() - trimmed_len;
    if pad > 2 || trimmed_len % 4 == 1 {
        return Err("malformed base64 length");
    }
    let mut out = Vec::with_capacity((trimmed_len * 3) / 4);
    let mut buf = 0u32;
    let mut bits = 0u8;
    for &b in &bytes[..trimmed_len] {
        let val = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'+' | b'-' => 62,
            b'/' | b'_' => 63,
            _ => return Err("invalid base64 character"),
        };
        buf = (buf << 6) | (val as u32);
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    Ok(out)
}

/// 按 Apple FairPlay SAMPLE-AES 音频语义原地解密单个 sample：
/// 每个 sample 独立以 `iv` 初始化 AES-128-CBC，解密 16 字节对齐前缀，尾部不足 16 字节原样保留。
fn decrypt_sample_aes128_cbc_in_place(cipher: &Aes128, iv: &[u8; 16], sample: &mut [u8]) {
    let aligned = (sample.len() / 16) * 16;
    if aligned == 0 {
        return;
    }
    let mut prev = *iv;
    for chunk in sample[..aligned].chunks_exact_mut(16) {
        let mut ct = [0u8; 16];
        ct.copy_from_slice(chunk);
        let mut block = aes::Block::from(ct);
        cipher.decrypt_block(&mut block);
        for i in 0..16 {
            chunk[i] = block[i] ^ prev[i];
        }
        prev = ct;
    }
}

fn decrypt_ranges_aes128_cbc_in_place(key: &[u8; 16], iv: &[u8; 16], buf: &mut [u8], samples: &[Range<usize>]) {
    let cipher = Aes128::new_from_slice(key).expect("AES-128 key is 16 bytes");
    for r in samples {
        decrypt_sample_aes128_cbc_in_place(&cipher, iv, &mut buf[r.clone()]);
    }
}

#[derive(Debug, Clone, Copy)]
struct BoxHeader {
    typ: [u8; 4],
    start: usize,
    /// payload 起始（跳过 size/type/largesize）
    body: usize,
    end: usize,
}

/// 遍历 `buf[range]` 内的同级 box，遇到畸形 box 即停止。
fn children(buf: &[u8], range: Range<usize>) -> Vec<BoxHeader> {
    let mut out = Vec::new();
    let mut pos = range.start;
    let end = range.end.min(buf.len());
    while pos + 8 <= end {
        let size = be_u32(buf, pos) as usize;
        let typ: [u8; 4] = buf[pos + 4..pos + 8].try_into().unwrap();
        let (len, header) = match size {
            0 => (end - pos, 8),
            1 => {
                if pos + 16 > end {
                    break;
                }
                (be_u64(buf, pos + 8) as usize, 16)
            }
            n => (n, 8),
        };
        if len < header || pos + len > end {
            break;
        }
        out.push(BoxHeader { typ, start: pos, body: pos + header, end: pos + len });
        pos += len;
    }
    out
}

fn find(buf: &[u8], range: Range<usize>, typ: &[u8; 4]) -> Option<BoxHeader> {
    children(buf, range).into_iter().find(|b| &b.typ == typ)
}

fn be_u32(buf: &[u8], pos: usize) -> u32 {
    u32::from_be_bytes(buf[pos..pos + 4].try_into().unwrap())
}

fn be_u64(buf: &[u8], pos: usize) -> u64 {
    u64::from_be_bytes(buf[pos..pos + 8].try_into().unwrap())
}

/// 待改写的 box 类型：(box 起始偏移, 新类型)。先只读扫描收集，再统一写入，
/// 这样同一套逻辑既能原地改写（wasm），也能写到副本里（服务端并行解密）。
type Renames = Vec<(usize, [u8; 4])>;

fn apply_renames(buf: &mut [u8], renames: &Renames) {
    for (start, typ) in renames {
        buf[start + 4..start + 8].copy_from_slice(typ);
    }
}

/// 改造 init segment (ftyp + moov)：
/// stsd 中每个 enca/encv 改回 frma 记录的原始编码 (ec-3/mp4a/alac...)，
/// 其 sinf 与 moov 下的 pssh 改为等长 free box。
/// sinf 改名后 body 清零：部分分离器（如 PotPlayer 的 Built-in MP4 Source）会按 QuickTime
/// `wave` 布局在 sample entry 内扫描 `frma`，把紧随其后的 schm 误当作 ALAC magic cookie。
pub fn patch_init_segment(init: &[u8]) -> Vec<u8> {
    let mut out = init.to_vec();
    patch_init_in_place(&mut out);
    out
}

/// `patch_init_segment` 的原地版本
pub fn patch_init_in_place(init: &mut [u8]) {
    let mut renames = Renames::new();
    let mut wipes: Vec<Range<usize>> = Vec::new();
    for moov in children(init, 0..init.len()).iter().filter(|b| &b.typ == b"moov") {
        for b in children(init, moov.body..moov.end) {
            match &b.typ {
                b"pssh" => renames.push((b.start, *b"free")),
                b"trak" => patch_trak(init, &b, &mut renames, &mut wipes),
                _ => {}
            }
        }
    }
    apply_renames(init, &renames);
    for r in wipes {
        init[r].fill(0);
    }
}

fn patch_trak(src: &[u8], trak: &BoxHeader, renames: &mut Renames, wipes: &mut Vec<Range<usize>>) {
    let stsd = find(src, trak.body..trak.end, b"mdia")
        .and_then(|b| find(src, b.body..b.end, b"minf"))
        .and_then(|b| find(src, b.body..b.end, b"stbl"))
        .and_then(|b| find(src, b.body..b.end, b"stsd"));
    let Some(stsd) = stsd else { return };

    // stsd: FullBox(4) + entry_count(4)，随后是 sample entries
    for entry in children(src, stsd.body + 8..stsd.end) {
        // SampleEntry(8) + AudioSampleEntry(20) / VisualSampleEntry(70) 后才是子 box
        let fields = match &entry.typ {
            b"enca" => 28,
            b"encv" => 78,
            _ => continue,
        };
        let Some(sinf) = find(src, entry.body + fields..entry.end, b"sinf") else { continue };
        let Some(frma) = find(src, sinf.body..sinf.end, b"frma") else { continue };
        if frma.body + 4 > frma.end {
            continue;
        }
        let original: [u8; 4] = src[frma.body..frma.body + 4].try_into().unwrap();
        renames.push((entry.start, original));
        renames.push((sinf.start, *b"free"));
        wipes.push(sinf.body..sinf.end);
    }
}

/// 使用统一 [`DecryptKey`]（Temari 模板或 Hiro AES-128-CBC 明文密钥）解密一个媒体分片 (moof + mdat)。
pub fn decrypt_fragment_with_key(frag: &[u8], key: &DecryptKey) -> Result<Vec<u8>, String> {
    let (samples, renames) = scan_fragment(frag)?;
    let mut out = frag.to_vec();
    apply_renames(&mut out, &renames);
    match key {
        DecryptKey::Template(tmpl) => decrypt_ranges_par(tmpl, frag, &samples, &mut out),
        DecryptKey::Aes128Cbc { key, iv } => decrypt_ranges_aes128_cbc_in_place(key, iv, &mut out, &samples),
    }
    Ok(out)
}

/// [`decrypt_fragment_with_key`] 的原地单线程版本，供浏览器 wasm 使用。
pub fn decrypt_fragment_in_place_with_key(frag: &mut [u8], key: &DecryptKey) -> Result<(), String> {
    let (samples, renames) = scan_fragment(frag)?;
    apply_renames(frag, &renames);
    match key {
        DecryptKey::Template(tmpl) => decrypt_ranges_in_place(tmpl, frag, &samples),
        DecryptKey::Aes128Cbc { key, iv } => decrypt_ranges_aes128_cbc_in_place(key, iv, frag, &samples),
    }
    Ok(())
}

/// 解密一个媒体分片 (moof + mdat)：
/// 1. 解析 tfhd/trun 得到每个 sample 的字节范围；
/// 2. 将 senc/saiz/saio、'seig'/'seam' 类型的 sgpd/sbgp 以及 pssh 改为等长 free box；
/// 3. 用 temari 线程池并行解密全部 sample，写入副本返回。
///
/// CPU 密集，调用方应放在阻塞线程中执行。
pub fn decrypt_fragment(frag: &[u8], tmpl: &Template) -> Result<Vec<u8>, String> {
    let (samples, renames) = scan_fragment(frag)?;
    let mut out = frag.to_vec();
    apply_renames(&mut out, &renames);
    decrypt_ranges_par(tmpl, frag, &samples, &mut out);
    Ok(out)
}

/// `decrypt_fragment` 的原地单线程版本，供没有线程的环境（浏览器 wasm）使用。
pub fn decrypt_fragment_in_place(frag: &mut [u8], tmpl: &Template) -> Result<(), String> {
    let (samples, renames) = scan_fragment(frag)?;
    apply_renames(frag, &renames);
    decrypt_ranges_in_place(tmpl, frag, &samples);
    Ok(())
}

/// 只读扫描分片，返回按顺序排列的 sample 字节范围与需要改为 free 的 box。
fn scan_fragment(frag: &[u8]) -> Result<(Vec<Range<usize>>, Renames), String> {
    let mut samples: Vec<Range<usize>> = Vec::new();
    let mut renames = Renames::new();
    let mut found_moof = false;

    for moof in children(frag, 0..frag.len()).iter().filter(|b| &b.typ == b"moof") {
        found_moof = true;
        for b in children(frag, moof.body..moof.end) {
            match &b.typ {
                b"pssh" => renames.push((b.start, *b"free")),
                b"traf" => parse_traf(frag, moof, &b, &mut samples, &mut renames)?,
                _ => {}
            }
        }
    }
    if !found_moof {
        return Err("No moof box found in fragment".into());
    }

    samples.retain(|r| !r.is_empty());
    let mut prev_end = 0;
    for r in &samples {
        if r.start < prev_end || r.end > frag.len() {
            return Err(format!("Sample range {r:?} is out of order or past fragment end {}", frag.len()));
        }
        prev_end = r.end;
    }
    Ok((samples, renames))
}

fn parse_traf(
    src: &[u8],
    moof: &BoxHeader,
    traf: &BoxHeader,
    samples: &mut Vec<Range<usize>>,
    renames: &mut Renames,
) -> Result<(), String> {
    let mut default_size: Option<u32> = None;
    // 未显式给出 data_offset 的 trun 紧接上一个 trun 的数据
    let mut next_data = moof.start;

    for b in children(src, traf.body..traf.end) {
        match &b.typ {
            b"tfhd" => {
                let mut r = Reader::full_box(src, &b)?;
                r.u32()?; // track_ID
                if r.flags & 0x01 != 0 {
                    return Err("tfhd base-data-offset is not supported".into());
                }
                if r.flags & 0x02 != 0 {
                    r.u32()?;
                }
                if r.flags & 0x08 != 0 {
                    r.u32()?;
                }
                if r.flags & 0x10 != 0 {
                    default_size = Some(r.u32()?);
                }
            }
            b"trun" => {
                let mut r = Reader::full_box(src, &b)?;
                let count = r.u32()? as usize;
                let mut pos = next_data;
                if r.flags & 0x01 != 0 {
                    let off = r.u32()? as i32 as i64;
                    pos = usize::try_from(moof.start as i64 + off)
                        .map_err(|_| "trun data_offset points before fragment start")?;
                }
                if r.flags & 0x04 != 0 {
                    r.u32()?;
                }
                // 每个 sample 至少占一个字段时，count 不能超过剩余字节，防止畸形 count
                if count > src.len() {
                    return Err(format!("Implausible trun sample_count {count}"));
                }
                samples.reserve(count);
                for _ in 0..count {
                    if r.flags & 0x100 != 0 {
                        r.u32()?;
                    }
                    let size = if r.flags & 0x200 != 0 {
                        r.u32()?
                    } else {
                        default_size.ok_or("Sample size missing from both trun and tfhd")?
                    } as usize;
                    if r.flags & 0x400 != 0 {
                        r.u32()?;
                    }
                    if r.flags & 0x800 != 0 {
                        r.u32()?;
                    }
                    samples.push(pos..pos + size);
                    pos += size;
                }
                next_data = pos;
            }
            b"senc" | b"saiz" | b"saio" => renames.push((b.start, *b"free")),
            b"sgpd" | b"sbgp" => {
                // FullBox(4) 后紧跟 grouping_type；只清除加密相关的 'seig' 与 Apple 换钥映射 'seam'
                if b.body + 8 <= b.end && matches!(&src[b.body + 4..b.body + 8], b"seig" | b"seam") {
                    renames.push((b.start, *b"free"));
                }
            }
            _ => {}
        }
    }
    Ok(())
}

/// FullBox 顺序读取器，越界返回错误而不是 panic。
struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
    end: usize,
    flags: u32,
}

impl<'a> Reader<'a> {
    fn full_box(buf: &'a [u8], b: &BoxHeader) -> Result<Self, String> {
        let mut r = Reader { buf, pos: b.body, end: b.end, flags: 0 };
        r.flags = r.u32()? & 0x00FF_FFFF;
        Ok(r)
    }

    fn u32(&mut self) -> Result<u32, String> {
        if self.pos + 4 > self.end {
            return Err("Truncated box".into());
        }
        let v = be_u32(self.buf, self.pos);
        self.pos += 4;
        Ok(v)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn mk_box(typ: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
        v.extend_from_slice(typ);
        v.extend_from_slice(body);
        v
    }

    pub(super) fn full(flags: u32, rest: &[u8]) -> Vec<u8> {
        let mut v = flags.to_be_bytes().to_vec();
        v.extend_from_slice(rest);
        v
    }

    #[test]
    fn test_patch_init_segment() {
        let frma = mk_box(b"frma", b"ec-3");
        let sinf = mk_box(b"sinf", &frma);
        let mut enca_body = vec![0u8; 28];
        enca_body.extend_from_slice(&sinf);
        let enca = mk_box(b"enca", &enca_body);
        let mut stsd_body = full(0, &1u32.to_be_bytes());
        stsd_body.extend_from_slice(&enca);
        let stsd = mk_box(b"stsd", &stsd_body);
        let stbl = mk_box(b"stbl", &stsd);
        let minf = mk_box(b"minf", &stbl);
        let mdia = mk_box(b"mdia", &minf);
        let trak = mk_box(b"trak", &mdia);
        let mut buf = mk_box(b"ftyp", b"isom");
        buf.extend_from_slice(&mk_box(b"moov", &trak));

        let patched = patch_init_segment(&buf);
        assert_eq!(patched.len(), buf.len());
        assert!(patched.windows(4).any(|w| w == b"ec-3"));
        assert!(patched.windows(4).any(|w| w == b"free"));
        assert!(!patched.windows(4).any(|w| w == b"enca"));
        assert!(!patched.windows(4).any(|w| w == b"sinf"));
        assert!(!patched.windows(4).any(|w| w == b"frma"), "sinf body must be wiped");
    }

    #[test]
    fn test_decrypt_fragment_sanitizes_and_locates_samples() {
        // tfhd: default-base-is-moof + default_sample_size=32
        let mut tfhd_rest = 1u32.to_be_bytes().to_vec();
        tfhd_rest.extend_from_slice(&32u32.to_be_bytes());
        let tfhd = mk_box(b"tfhd", &full(0x020010, &tfhd_rest));
        let senc = mk_box(b"senc", &full(0, &[0; 4]));
        let roll = mk_box(b"sgpd", &full(0, b"roll"));
        let seig = mk_box(b"sgpd", &full(0, b"seig"));

        let trun_len = 8 + 4 + 4 + 4;
        let traf_len = 8 + tfhd.len() + senc.len() + roll.len() + seig.len() + trun_len;
        let moof_len = 8 + traf_len;
        let mut trun_rest = 2u32.to_be_bytes().to_vec();
        trun_rest.extend_from_slice(&((moof_len + 8) as u32).to_be_bytes());
        let trun = mk_box(b"trun", &full(0x01, &trun_rest));
        let traf = mk_box(b"traf", &[tfhd, senc, roll, seig, trun].concat());
        let mut frag = mk_box(b"moof", &traf);
        assert_eq!(frag.len(), moof_len);
        frag.extend_from_slice(&mk_box(b"mdat", &[0xAB; 64]));

        let out = decrypt_fragment(&frag, fixed_template()).unwrap();
        assert_eq!(out.len(), frag.len());
        assert!(!out.windows(4).any(|w| w == b"senc"));
        assert!(out.windows(4).any(|w| w == b"roll"), "non-encryption sgpd must be kept");
        assert_eq!(out.windows(4).filter(|w| w == b"sgpd").count(), 1, "'seig' sgpd must be freed");
        assert_ne!(&out[moof_len + 8..], &frag[moof_len + 8..], "mdat samples must be decrypted");

        let mut in_place = frag.clone();
        decrypt_fragment_in_place(&mut in_place, fixed_template()).unwrap();
        assert_eq!(in_place, out, "in-place (wasm) path must match the parallel path");
    }

    #[test]
    fn test_decrypt_fragment_rejects_garbage() {
        assert!(decrypt_fragment(&[0u8; 32], fixed_template()).is_err());
        assert!(decrypt_fragment_in_place(&mut [0u8; 32], fixed_template()).is_err());
    }

    #[test]
    fn test_fixed_template_loads() {
        assert_eq!(fixed_template().ctx.len(), temari::rounds::CTX_SIZE);
        assert!(matches!(fixed_key(), DecryptKey::Template(_)));
    }

    #[test]
    fn test_aes128_cbc_nist_sp800_38a_vector() {
        // NIST SP 800-38A F.2.2 CBC-AES128.Decrypt (前两块 + 5 字节未对齐明文尾)
        let key = decode_16_bytes("2b7e151628aed2a6abf7158809cf4f3c", "key").unwrap();
        let iv = decode_16_bytes("000102030405060708090a0b0c0d0e0f", "iv").unwrap();
        let mut buf: Vec<u8> = [
            0x76, 0x49, 0xab, 0xac, 0x81, 0x19, 0xb2, 0x46, 0xce, 0xe9, 0x8e, 0x9b, 0x12, 0xe9, 0x19, 0x7d,
            0x50, 0x86, 0xcb, 0x9b, 0x50, 0x72, 0x19, 0xee, 0x95, 0xdb, 0x11, 0x3a, 0x91, 0x76, 0x78, 0xb2,
            0xde, 0xad, 0xbe, 0xef, 0x42,
        ]
        .to_vec();
        let expected: [u8; 37] = [
            0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a,
            0xae, 0x2d, 0x8a, 0x57, 0x1e, 0x03, 0xac, 0x9c, 0x9e, 0xb7, 0x6f, 0xac, 0x45, 0xaf, 0x8e, 0x51,
            0xde, 0xad, 0xbe, 0xef, 0x42,
        ];
        let cipher = Aes128::new_from_slice(&key).unwrap();
        decrypt_sample_aes128_cbc_in_place(&cipher, &iv, &mut buf);
        assert_eq!(buf.as_slice(), &expected);
    }

    #[test]
    fn test_key_from_json_dual_mode() {
        assert!(matches!(key_from_json(FIXED_TEMPLATE_JSON).unwrap(), DecryptKey::Template(_)));

        let hex_json = r#"{"format":"aes-128-cbc","key":"2b7e151628aed2a6abf7158809cf4f3c","iv":"000102030405060708090a0b0c0d0e0f","keyUri":"skd://example"}"#;
        match key_from_json(hex_json).unwrap() {
            DecryptKey::Aes128Cbc { key, iv } => {
                assert_eq!(key[0], 0x2b);
                assert_eq!(iv[15], 0x0f);
            }
            _ => panic!("expected Aes128Cbc"),
        }

        // base64 16B key/iv (含/不含 '=' 填充)
        let b64_json = r#"{"key":"K34VFiiu0qar9xWICc9PPA==","iv":"AAECAwQFBgcICQoLDA0ODw"}"#;
        match key_from_json(b64_json).unwrap() {
            DecryptKey::Aes128Cbc { key, iv } => {
                assert_eq!(key, decode_16_bytes("2b7e151628aed2a6abf7158809cf4f3c", "key").unwrap());
                assert_eq!(iv, decode_16_bytes("000102030405060708090a0b0c0d0e0f", "iv").unwrap());
            }
            _ => panic!("expected Aes128Cbc from base64"),
        }

        assert!(key_from_json(r#"{"format":"aes-128-ctr","key":"2b7e151628aed2a6abf7158809cf4f3c","iv":"000102030405060708090a0b0c0d0e0f"}"#).is_err());
        assert!(key_from_json(r#"{"key":"deadbeef","iv":"000102030405060708090a0b0c0d0e0f"}"#).is_err());
        assert!(key_from_json(r#"{"foo":"bar"}"#).is_err());
    }

    #[test]
    fn test_decrypt_fragment_with_aes128_cbc_resets_iv_per_sample_and_keeps_tail() {
        let key_obj = key_from_json(
            r#"{"format":"aes-128-cbc","key":"2b7e151628aed2a6abf7158809cf4f3c","iv":"000102030405060708090a0b0c0d0e0f"}"#,
        )
        .unwrap();

        // sample 1 = 37B（两块 NIST 密文 + 5B 尾）, sample 2 = 15B（短于 1 块，全保留）, sample 3 = 16B（一块 NIST 密文，IV 重置）
        let s1: [u8; 37] = [
            0x76, 0x49, 0xab, 0xac, 0x81, 0x19, 0xb2, 0x46, 0xce, 0xe9, 0x8e, 0x9b, 0x12, 0xe9, 0x19, 0x7d,
            0x50, 0x86, 0xcb, 0x9b, 0x50, 0x72, 0x19, 0xee, 0x95, 0xdb, 0x11, 0x3a, 0x91, 0x76, 0x78, 0xb2,
            0x11, 0x22, 0x33, 0x44, 0x55,
        ];
        let s2: [u8; 15] = [0xaa; 15];
        let s3: [u8; 16] = [
            0x76, 0x49, 0xab, 0xac, 0x81, 0x19, 0xb2, 0x46, 0xce, 0xe9, 0x8e, 0x9b, 0x12, 0xe9, 0x19, 0x7d,
        ];

        let tfhd = mk_box(b"tfhd", &full(0x020000, &1u32.to_be_bytes()));
        let senc = mk_box(b"senc", &full(0, &[0; 4]));
        let trun_len = 8 + 4 + 4 + 4 + 3 * 4;
        let traf_len = 8 + tfhd.len() + senc.len() + trun_len;
        let moof_len = 8 + traf_len;
        let mut trun_rest = 3u32.to_be_bytes().to_vec();
        trun_rest.extend_from_slice(&((moof_len + 8) as u32).to_be_bytes());
        trun_rest.extend_from_slice(&(s1.len() as u32).to_be_bytes());
        trun_rest.extend_from_slice(&(s2.len() as u32).to_be_bytes());
        trun_rest.extend_from_slice(&(s3.len() as u32).to_be_bytes());
        let trun = mk_box(b"trun", &full(0x0201, &trun_rest));
        let traf = mk_box(b"traf", &[tfhd, senc, trun].concat());
        let mut frag = mk_box(b"moof", &traf);
        assert_eq!(frag.len(), moof_len);
        let mut mdat_body = Vec::new();
        mdat_body.extend_from_slice(&s1);
        mdat_body.extend_from_slice(&s2);
        mdat_body.extend_from_slice(&s3);
        frag.extend_from_slice(&mk_box(b"mdat", &mdat_body));

        let out = decrypt_fragment_with_key(&frag, &key_obj).unwrap();
        let mut in_place = frag.clone();
        decrypt_fragment_in_place_with_key(&mut in_place, &key_obj).unwrap();
        assert_eq!(in_place, out);

        let mdat = &out[moof_len + 8..];
        let exp_b1 = [0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a];
        let exp_b2 = [0xae, 0x2d, 0x8a, 0x57, 0x1e, 0x03, 0xac, 0x9c, 0x9e, 0xb7, 0x6f, 0xac, 0x45, 0xaf, 0x8e, 0x51];
        assert_eq!(&mdat[0..16], &exp_b1);
        assert_eq!(&mdat[16..32], &exp_b2);
        assert_eq!(&mdat[32..37], &[0x11, 0x22, 0x33, 0x44, 0x55]);
        assert_eq!(&mdat[37..52], &s2);
        assert_eq!(&mdat[52..68], &exp_b1, "sample 3 must reset IV independently");
    }
}
