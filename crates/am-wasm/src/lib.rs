//! am-hook 浏览器端解密的 wasm 导出（C ABI），JS 调用方见 `src/ui/hook-worker.js`。
//!
//! 用法：`hook_alloc` 申请缓冲区 → 写入数据 → 调用处理函数（原地改写，长度不变）→ 读回 → `hook_free`。
//! 失败时返回值为 0 / null，错误信息通过 `hook_error_ptr` / `hook_error_len` 读取。

use std::alloc::{alloc, dealloc, Layout};
use std::cell::RefCell;

use am_mp4::{decrypt_fragment_in_place_with_key, fixed_key, key_from_json, patch_init_in_place, DecryptKey};

thread_local! {
    static LAST_ERROR: RefCell<String> = const { RefCell::new(String::new()) };
}

fn set_error(msg: String) {
    LAST_ERROR.with(|e| *e.borrow_mut() = msg);
}

#[no_mangle]
pub extern "C" fn hook_error_ptr() -> *const u8 {
    LAST_ERROR.with(|e| e.borrow().as_ptr())
}

#[no_mangle]
pub extern "C" fn hook_error_len() -> usize {
    LAST_ERROR.with(|e| e.borrow().len())
}

#[no_mangle]
pub extern "C" fn hook_alloc(len: usize) -> *mut u8 {
    // SAFETY: 尺寸至少为 1，对齐为 1
    unsafe { alloc(Layout::from_size_align_unchecked(len.max(1), 1)) }
}

/// # Safety
/// `ptr` / `len` 必须来自同一次 `hook_alloc`。
#[no_mangle]
pub unsafe extern "C" fn hook_free(ptr: *mut u8, len: usize) {
    if !ptr.is_null() {
        dealloc(ptr, Layout::from_size_align_unchecked(len.max(1), 1));
    }
}

/// 内嵌的固定 key 句柄（每条轨道第一个 fragment 使用），无需释放。
#[no_mangle]
pub extern "C" fn hook_fixed_template() -> *const DecryptKey {
    fixed_key()
}

/// 解析 `/key` 返回的 `data` JSON（同时兼容 wrapper-lite Temari 模板与 Hiro 明文 AES-128-CBC），
/// 返回不透明句柄，需用 `hook_template_free` 释放。
///
/// # Safety
/// `ptr` 必须指向 `len` 字节的可读内存。
#[no_mangle]
pub unsafe extern "C" fn hook_template_load(ptr: *const u8, len: usize) -> *mut DecryptKey {
    let bytes = std::slice::from_raw_parts(ptr, len);
    let parsed = std::str::from_utf8(bytes)
        .map_err(|e| format!("key JSON is not UTF-8: {e}"))
        .and_then(key_from_json);
    match parsed {
        Ok(k) => Box::into_raw(Box::new(k)),
        Err(e) => {
            set_error(e);
            std::ptr::null_mut()
        }
    }
}

/// # Safety
/// `tmpl` 必须来自 `hook_template_load` 且未被释放过。
#[no_mangle]
pub unsafe extern "C" fn hook_template_free(tmpl: *mut DecryptKey) {
    if !tmpl.is_null() {
        drop(Box::from_raw(tmpl));
    }
}

/// 原地改写 init segment（enca → 原始编码，sinf / pssh → free）。
///
/// # Safety
/// `ptr` 必须指向 `len` 字节的可写内存。
#[no_mangle]
pub unsafe extern "C" fn hook_patch_init(ptr: *mut u8, len: usize) {
    patch_init_in_place(std::slice::from_raw_parts_mut(ptr, len));
}

/// 原地解密一个 fragment (moof + mdat)，成功返回 1，失败返回 0。
///
/// # Safety
/// `tmpl` 为有效句柄，`ptr` 必须指向 `len` 字节的可写内存。
#[no_mangle]
pub unsafe extern "C" fn hook_decrypt_fragment(tmpl: *const DecryptKey, ptr: *mut u8, len: usize) -> u32 {
    if tmpl.is_null() {
        set_error("null template".into());
        return 0;
    }
    match decrypt_fragment_in_place_with_key(std::slice::from_raw_parts_mut(ptr, len), &*tmpl) {
        Ok(()) => 1,
        Err(e) => {
            set_error(e);
            0
        }
    }
}

/// Repair an already decrypted fragment using its own track's init segment.
/// No instance-global codec state: worker pools can interleave different tracks.
/// # Safety
/// `ptr` points to `len` writable bytes and `init` to `init_len` readable bytes;
/// the two regions must not overlap.
#[no_mangle]
pub unsafe extern "C" fn hook_repair_alac(
    ptr: *mut u8,
    len: usize,
    init: *const u8,
    init_len: usize,
) -> u32 {
    if ptr.is_null() || init.is_null() {
        set_error("null ALAC repair input".into());
        return 0;
    }
    let Some(track) = am_mp4::alac_track(std::slice::from_raw_parts(init, init_len)) else {
        return 1;
    };
    match am_mp4::repair_alac_fragment(std::slice::from_raw_parts_mut(ptr, len), &track) {
        Ok(_) => 1,
        Err(e) => {
            set_error(e);
            0
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wasm_c_abi_loads_and_decrypts_hiro_aes128_cbc_key() {
        let json = br#"{"format":"aes-128-cbc","key":"2b7e151628aed2a6abf7158809cf4f3c","iv":"000102030405060708090a0b0c0d0e0f"}"#;
        let handle = unsafe { hook_template_load(json.as_ptr(), json.len()) };
        assert!(!handle.is_null(), "hook_template_load must accept Hiro AES-128-CBC JSON");

        // 构造一个带 1 个 16 字节 NIST 密文 sample 的最小 moof+mdat fragment
        let mk_box = |typ: &[u8; 4], body: &[u8]| -> Vec<u8> {
            let mut v = ((body.len() + 8) as u32).to_be_bytes().to_vec();
            v.extend_from_slice(typ);
            v.extend_from_slice(body);
            v
        };
        let mut tfhd_body = 0x020010u32.to_be_bytes().to_vec();
        tfhd_body.extend_from_slice(&1u32.to_be_bytes());
        tfhd_body.extend_from_slice(&16u32.to_be_bytes());
        let tfhd = mk_box(b"tfhd", &tfhd_body);
        let trun_len = 8 + 4 + 4 + 4;
        let moof_len = 8 + 8 + tfhd.len() + trun_len;
        let mut trun_body = 0x01u32.to_be_bytes().to_vec();
        trun_body.extend_from_slice(&1u32.to_be_bytes());
        trun_body.extend_from_slice(&((moof_len + 8) as u32).to_be_bytes());
        let trun = mk_box(b"trun", &trun_body);
        let traf = mk_box(b"traf", &[tfhd, trun].concat());
        let mut frag = mk_box(b"moof", &traf);
        let ct: [u8; 16] = [
            0x76, 0x49, 0xab, 0xac, 0x81, 0x19, 0xb2, 0x46, 0xce, 0xe9, 0x8e, 0x9b, 0x12, 0xe9, 0x19, 0x7d,
        ];
        frag.extend_from_slice(&mk_box(b"mdat", &ct));

        let ok = unsafe { hook_decrypt_fragment(handle, frag.as_mut_ptr(), frag.len()) };
        assert_eq!(ok, 1);
        let expected_pt: [u8; 16] = [
            0x6b, 0xc1, 0xbe, 0xe2, 0x2e, 0x40, 0x9f, 0x96, 0xe9, 0x3d, 0x7e, 0x11, 0x73, 0x93, 0x17, 0x2a,
        ];
        assert_eq!(&frag[moof_len + 8..], &expected_pt);

        unsafe { hook_template_free(handle) };
    }
}
