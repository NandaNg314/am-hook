//! 命令行 CENC/CBCS fMP4 解密并解碎片工具：
//!   usage: cenc-tool <input.mp4> <key_or_b64key> <output.m4a>
//!
//! 供 am-cloud 的 M4P/Widevine 回退链调用，直接复用仓库内 `am-media`
//! 的 `cenc::decrypt_init` / `cenc::decrypt_fragment` / `defrag::defragment`。

use std::env;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::Path;
use std::process;

use am_media::bmff::{self, put64, Atom};
use am_media::cenc::{self, FragmentOutcome};
use am_media::defrag::{self, Options};
use am_media::frag::{Tfhd, Trun, TFHD_BASE_DATA_OFFSET, TRUN_DATA_OFFSET};
use am_media::readahead::Sink;
use am_media::{Error, Result};
use base64::Engine as _;

struct FileSink(BufWriter<File>);

impl Sink for FileSink {
    fn write(&mut self, buf: &[u8]) -> Result<()> {
        self.0
            .write_all(buf)
            .map_err(|e| Error::msg(format!("write output failed: {e}")))
    }
}

fn parse_key(raw: &str) -> Result<[u8; 16]> {
    let trimmed = raw.trim();
    if trimmed.len() == 32 && trimmed.bytes().all(|b| b.is_ascii_hexdigit()) {
        let mut out = [0u8; 16];
        for i in 0..16 {
            out[i] = u8::from_str_radix(&trimmed[i * 2..i * 2 + 2], 16)
                .map_err(|e| Error::msg(format!("invalid hex key: {e}")))?;
        }
        return Ok(out);
    }
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed)
        .or_else(|_| base64::engine::general_purpose::STANDARD_NO_PAD.decode(trimmed))
        .map_err(|e| Error::msg(format!("invalid key (expected 32-char hex or base64): {e}")))?;
    if decoded.len() != 16 {
        return Err(Error::msg(format!(
            "invalid key length: got {} bytes, expected 16",
            decoded.len()
        )));
    }
    let mut out = [0u8; 16];
    out.copy_from_slice(&decoded);
    Ok(out)
}

/// 逐个记录原始 moof 内每个 (traf, trun) 样本相对原 mdat payload 起始位置的偏移，
/// 用于在剔除加密 box、丢弃 styp/sidx/free 并重排 moof/mdat 之后，将每个 tfhd/trun
/// 的偏移精确对齐到新输出缓冲中的 mdat payload。
fn collect_relative_trun_offsets(
    moof: &Atom,
    old_moof_start: u64,
    old_mdat_payload_start: u64,
) -> Result<Vec<Vec<Option<i64>>>> {
    let mut out = Vec::new();
    for traf in moof.all(b"traf") {
        let tfhd = Tfhd::parse(
            traf.child(b"tfhd")
                .ok_or_else(|| Error::new("traf has no tfhd"))?,
        )?;
        let old_base = tfhd.base_data_offset.unwrap_or(old_moof_start) as i64;
        let mut trun_rels = Vec::new();
        for trun in traf.all(b"trun") {
            if let Some(off) = Trun::data_offset(trun) {
                let old_abs = old_base + off as i64;
                trun_rels.push(Some(old_abs - old_mdat_payload_start as i64));
            } else {
                trun_rels.push(None);
            }
        }
        out.push(trun_rels);
    }
    Ok(out)
}

fn rewrite_moof_offsets(
    moof: &mut Atom,
    new_moof_start: u64,
    new_mdat_header: u64,
    rel_offsets: &[Vec<Option<i64>>],
) -> Result<()> {
    let new_moof_size = moof.size();
    let new_mdat_payload_start = new_moof_start + new_moof_size + new_mdat_header;
    for (ti, traf) in moof
        .children_mut()
        .iter_mut()
        .filter(|c| &c.kind == b"traf")
        .enumerate()
    {
        // 如果 tfhd 显式携带了 base_data_offset，统一重置为新的 moof 起点，
        // 避免丢弃前置辅助 box 后旧绝对偏移失效。
        if let Some(tfhd_atom) = traf.child_mut(b"tfhd") {
            let tfhd = Tfhd::parse(tfhd_atom)?;
            if tfhd.flags & TFHD_BASE_DATA_OFFSET != 0 {
                let b = tfhd_atom.bytes_mut();
                if b.len() >= 16 {
                    put64(b, 8, new_moof_start);
                }
            }
        }
        let trun_rels = rel_offsets.get(ti).map(Vec::as_slice).unwrap_or(&[]);
        for (ri, trun) in traf
            .children_mut()
            .iter_mut()
            .filter(|c| &c.kind == b"trun")
            .enumerate()
        {
            if let Some(Some(rel)) = trun_rels.get(ri) {
                let target_abs = new_mdat_payload_start as i64 + *rel;
                let new_off = target_abs - new_moof_start as i64;
                if trun.bytes().len() >= 12
                    && (am_media::bmff::be32(trun.bytes(), 0) & TRUN_DATA_OFFSET) != 0
                {
                    Trun::set_data_offset(trun, new_off as i32);
                }
            }
        }
    }
    Ok(())
}

/// 将加密的 fragmented MP4（init + 若干 moof/mdat）原地解密为明文 fragmented MP4，
/// 再经 `defrag::defragment(..., Options::song())` 封装为标准 progressive M4A。
fn decrypt_fmp4(raw: &[u8], key: &[u8; 16]) -> Result<Vec<u8>> {
    let mut decrypted = Vec::with_capacity(raw.len());
    let mut info = None;
    let mut pending_moof: Option<(Atom, u64)> = None;

    for span in bmff::spans(raw, 0, raw.len())? {
        match &span.kind {
            b"ftyp" => {
                decrypted.extend_from_slice(&raw[span.start..span.end]);
            }
            b"moov" => {
                let mut moov = Atom::from_span(raw, &span)?;
                info = Some(cenc::decrypt_init(&mut moov)?);
                moov.encode(&mut decrypted);
            }
            b"moof" => {
                let moof = Atom::from_span(raw, &span)?;
                pending_moof = Some((moof, span.start as u64));
            }
            b"mdat" => {
                let Some((mut moof, moof_start)) = pending_moof.take() else {
                    decrypted.extend_from_slice(&raw[span.start..span.end]);
                    continue;
                };
                let Some(ref dec_info) = info else {
                    return Err(Error::new("mdat/moof encountered before moov init"));
                };
                let payload = span.payload();
                let old_mdat_payload_start = payload.start as u64;
                let rel_offsets =
                    collect_relative_trun_offsets(&moof, moof_start, old_mdat_payload_start)?;
                let mut mdat_body = raw[payload].to_vec();
                let outcome = cenc::decrypt_fragment(
                    &mut moof,
                    moof_start,
                    &mut mdat_body,
                    old_mdat_payload_start,
                    dec_info,
                    key,
                )?;
                if matches!(outcome, FragmentOutcome::NoSenc) {
                    // 未加密分片按原样写入，但仍需重对齐新的 moof/mdat 偏移
                }
                let new_moof_start = decrypted.len() as u64;
                let new_mdat_header = if mdat_body.len() as u64 + 8 > u32::MAX as u64 {
                    16
                } else {
                    8
                };
                rewrite_moof_offsets(&mut moof, new_moof_start, new_mdat_header, &rel_offsets)?;
                moof.encode(&mut decrypted);
                Atom::data(b"mdat", mdat_body).encode(&mut decrypted);
            }
            _ => {
                // 忽略 styp/sidx/free/mfra 等辅助 box，避免干扰后续 defrag
            }
        }
    }

    if info.is_none() {
        return Err(Error::new("missing moov box in input fMP4"));
    }
    Ok(decrypted)
}

fn run(input_path: &Path, key_str: &str, output_path: &Path) -> Result<()> {
    let key = parse_key(key_str)?;
    let raw = fs::read(input_path)
        .map_err(|e| Error::msg(format!("failed to read {}: {e}", input_path.display())))?;
    let clear_fmp4 = decrypt_fmp4(&raw, &key)?;

    let out_file = File::create(output_path)
        .map_err(|e| Error::msg(format!("failed to create {}: {e}", output_path.display())))?;
    let mut sink = FileSink(BufWriter::new(out_file));
    defrag::defragment(clear_fmp4.as_slice(), &mut sink, &Options::song())?;
    sink.0
        .flush()
        .map_err(|e| Error::msg(format!("flush output failed: {e}")))?;
    Ok(())
}

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() != 4 {
        eprintln!("usage: cenc-tool <input.mp4> <key_or_b64key> <output.m4a>");
        process::exit(2);
    }
    if let Err(err) = run(Path::new(&args[1]), &args[2], Path::new(&args[3])) {
        eprintln!("cenc-tool error: {err}");
        process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use am_media::crypto::Aes;

    fn leaf(kind: &[u8; 4], body: &[u8]) -> Vec<u8> {
        let mut out = Vec::with_capacity(8 + body.len());
        out.extend_from_slice(&((8 + body.len()) as u32).to_be_bytes());
        out.extend_from_slice(kind);
        out.extend_from_slice(body);
        out
    }

    fn full(kind: &[u8; 4], version: u8, flags: u32, body: &[u8]) -> Vec<u8> {
        let vf = ((version as u32) << 24) | (flags & 0x00ff_ffff);
        let mut v = Vec::with_capacity(4 + body.len());
        v.extend_from_slice(&vf.to_be_bytes());
        v.extend_from_slice(body);
        leaf(kind, &v)
    }

    #[test]
    fn parse_hex_and_base64_keys() {
        let hex_key = "00112233445566778899aabbccddeeff";
        let expected: [u8; 16] = [
            0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd,
            0xee, 0xff,
        ];
        assert_eq!(parse_key(hex_key).unwrap(), expected);
        let b64 = base64::engine::general_purpose::STANDARD.encode(expected);
        assert_eq!(parse_key(&b64).unwrap(), expected);
        assert!(parse_key("not-a-valid-key").is_err());
        assert!(parse_key("0011").is_err());
    }

    #[test]
    fn decrypt_and_defragment_cbcs_fmp4_with_auxiliary_boxes() {
        let key: [u8; 16] = [0x42; 16];
        let iv: [u8; 16] = [0x11; 16];
        let clear_sample = [0x5au8; 64];

        // 使用 cbcs 全块加密（skip=0）加密样本
        let aes = Aes::new(&key);
        let mut enc_sample = clear_sample;
        let mut prev = iv;
        for chunk in enc_sample.chunks_exact_mut(16) {
            let b: &mut [u8; 16] = chunk.try_into().unwrap();
            for i in 0..16 {
                b[i] ^= prev[i];
            }
            aes.encrypt(b);
            prev = *b;
        }
        assert_ne!(enc_sample, clear_sample);

        // 构造最小 ftyp + moov (含 enca + sinf(frma=mp4a, schm=cbcs, tenc)) + styp + moof + mdat
        let ftyp = leaf(b"ftyp", b"iso5\0\0\0\x01iso5mp42");
        let mut mvhd_body = vec![0u8; 96];
        mvhd_body[8..12].copy_from_slice(&44100u32.to_be_bytes());
        mvhd_body[92..96].copy_from_slice(&2u32.to_be_bytes());
        let mvhd = full(b"mvhd", 0, 0, &mvhd_body);

        let mut tkhd_body = vec![0u8; 80];
        tkhd_body[8..12].copy_from_slice(&1u32.to_be_bytes());
        let tkhd = full(b"tkhd", 0, 3, &tkhd_body);

        let mut mdhd_body = vec![0u8; 20];
        mdhd_body[8..12].copy_from_slice(&44100u32.to_be_bytes());
        let mdhd = full(b"mdhd", 0, 0, &mdhd_body);
        let hdlr = full(b"hdlr", 0, 0, &[vec![0u8; 4], b"soun".to_vec(), vec![0u8; 13]].concat());

        let tenc = full(
            b"tenc",
            1,
            0,
            &[vec![0, 0x10, 1, 0], vec![1u8; 16], vec![16], iv.to_vec()].concat(),
        );
        let sinf = leaf(
            b"sinf",
            &[
                leaf(b"frma", b"mp4a"),
                full(b"schm", 0, 0, &[b"cbcs".to_vec(), 0x10000u32.to_be_bytes().to_vec()].concat()),
                leaf(b"schi", &tenc),
            ]
            .concat(),
        );
        let enca = leaf(b"enca", &[vec![0u8; 28], leaf(b"esds", &[0u8; 8]), sinf].concat());
        let stsd = full(b"stsd", 0, 0, &[1u32.to_be_bytes().to_vec(), enca].concat());
        let stbl = leaf(b"stbl", &stsd);
        let minf = leaf(b"minf", &stbl);
        let mdia = leaf(b"mdia", &[mdhd, hdlr, minf].concat());
        let trak = leaf(b"trak", &[tkhd, mdia].concat());
        let trex = full(
            b"trex",
            0,
            0,
            &[1u32, 1, 1024, 0, 0]
                .iter()
                .flat_map(|v| v.to_be_bytes())
                .collect::<Vec<_>>(),
        );
        let mvex = leaf(b"mvex", &trex);
        let moov = leaf(b"moov", &[mvhd, trak, mvex].concat());

        let styp = leaf(b"styp", b"msdh\0\0\0\0");
        let mfhd = full(b"mfhd", 0, 0, &1u32.to_be_bytes());
        let tfhd = full(b"tfhd", 0, 0x020000, &1u32.to_be_bytes());
        let tfdt = full(b"tfdt", 0, 0, &0u32.to_be_bytes());
        let senc = full(b"senc", 0, 0, &1u32.to_be_bytes());
        // 先预估 trun data_offset = moof.len() + 8（占位后按实长回填）
        let make_trun = |off: i32| {
            full(
                b"trun",
                0,
                0x000301,
                &[
                    1u32.to_be_bytes(),
                    (off as u32).to_be_bytes(),
                    1024u32.to_be_bytes(),
                    (enc_sample.len() as u32).to_be_bytes(),
                ]
                .concat(),
            )
        };
        let dummy_traf = leaf(b"traf", &[tfhd.clone(), tfdt.clone(), make_trun(0), senc.clone()].concat());
        let dummy_moof = leaf(b"moof", &[mfhd.clone(), dummy_traf].concat());
        let real_trun = make_trun((dummy_moof.len() + 8) as i32);
        let traf = leaf(b"traf", &[tfhd, tfdt, real_trun, senc].concat());
        let moof = leaf(b"moof", &[mfhd, traf].concat());
        let mdat = leaf(b"mdat", &enc_sample);

        let raw = [ftyp, moov, styp, moof, mdat].concat();
        let clear_fmp4 = decrypt_fmp4(&raw, &key).unwrap();
        let mut progressive = Vec::new();
        defrag::defragment(clear_fmp4.as_slice(), &mut progressive, &Options::song()).unwrap();

        let atoms = bmff::parse(&progressive).unwrap();
        assert_eq!(atoms[0].kind, *b"ftyp");
        assert_eq!(atoms[1].kind, *b"moov");
        assert_eq!(atoms[2].kind, *b"mdat");
        assert_eq!(atoms[2].bytes(), &clear_sample);
        let out_stsd = atoms[1]
            .path(&[b"trak", b"mdia", b"minf", b"stbl", b"stsd"])
            .unwrap();
        assert_eq!(out_stsd.children()[0].kind, *b"mp4a");
    }
}
