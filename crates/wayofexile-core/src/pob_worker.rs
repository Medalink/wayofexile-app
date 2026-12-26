use std::path::Path;

use crate::advice::{
    AdviceLoadMeta, AdviceLoadOptions, AdviceObjective, AdviceResponse, AdviceSection,
    PriceSnapshot,
};
use crate::error::Result;
use crate::model::{PobCalcOptions, PobCalcSummary, PobItemImpact};

const HARNESS_LUA: &str = include_str!("pob_harness.lua");
const ADVISOR_LUA: &str = include_str!("pob_advisor.lua");
const RANKING_VERSION: u32 = 1;

pub fn advice_rules() -> &'static str {
    static RULES: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    RULES.get_or_init(|| {
        crate::upload::payload_hash(&format!(
            "{HARNESS_LUA}{ADVISOR_LUA}ranking:{RANKING_VERSION}"
        ))
    })
}

#[derive(Debug, Clone)]
pub struct PobAdviceRequest<'a> {
    pub xml: &'a str,
    pub source: &'a str,
    pub options: &'a PobCalcOptions,
    pub advice_options: &'a AdviceLoadOptions,
    pub section: AdviceSection,
    pub objective: AdviceObjective,
    pub prices: Option<&'a PriceSnapshot>,
}

#[derive(Debug, Clone)]
pub struct PobCalcOutput {
    pub runtime_version: String,
    pub boot_ms: u64,
    pub calc_ms: u64,
    pub compare_ms: Option<u64>,
    pub calc: PobCalcSummary,
    pub compare: Option<PobItemImpact>,
}

#[derive(Debug, Clone)]
pub struct PobAdviceOutput {
    pub boot_ms: u64,
    pub load_ms: u64,
    pub total_ms: u64,
    pub max_chunk_ms: u64,
    pub chunks: usize,
    pub total_calcs: usize,
    pub response: AdviceResponse,
    pub meta: AdviceLoadMeta,
}

#[cfg(windows)]
mod platform {
    use std::cell::RefCell;
    use std::ffi::{CStr, c_char, c_int, c_void};
    use std::fs;
    use std::io::{self, BufRead, Read, Write};
    use std::os::windows::ffi::OsStrExt;
    use std::path::{Component, Path, PathBuf};
    use std::ptr;
    use std::slice;
    use std::time::{Instant, UNIX_EPOCH};

    use flate2::Compression;
    use flate2::read::{GzDecoder, ZlibDecoder};
    use flate2::write::{GzEncoder, ZlibEncoder};
    use serde::Deserialize;

    use crate::advice::{
        AdviceLoadMeta, AdviceLoadOptions, AdviceResponse, AdviceSection, DeathTypeCounts,
        partition_and_rank_rows, sanitize_baseline,
    };
    use crate::error::{Error, Result};
    use crate::model::{PobCalcOptions, PobCalcSummary, PobItemImpact};
    use crate::pob_calc::{
        RawItemDelta, WorkerRequest, WorkerResponse, classify_item_impact, normalize_boss_mode,
        sanitize_summary,
    };

    use super::{ADVISOR_LUA, HARNESS_LUA, PobAdviceOutput, PobAdviceRequest, PobCalcOutput};

    const LOAD_WITH_ALTERED_SEARCH_PATH: u32 = 0x0000_0008;
    const LUA_GLOBALSINDEX: c_int = -10002;
    const LUA_TBOOLEAN: c_int = 1;
    const LUA_TNUMBER: c_int = 3;
    const LUA_TSTRING: c_int = 4;
    const LUA_TTABLE: c_int = 5;
    const LUA_TNIL: c_int = 0;
    const MAX_JSON_DEPTH: usize = 32;
    const MAX_INFLATE_BYTES: usize = 16 * 1024 * 1024;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn LoadLibraryExW(lib_file_name: *const u16, file: *mut c_void, flags: u32) -> *mut c_void;
        fn GetProcAddress(module: *mut c_void, proc_name: *const c_char) -> *mut c_void;
        fn FreeLibrary(lib_module: *mut c_void) -> i32;
    }

    type LuaCFunction = unsafe extern "C" fn(*mut c_void) -> c_int;
    type LuaLNewState = unsafe extern "C" fn() -> *mut c_void;
    type LuaLOpenLibs = unsafe extern "C" fn(*mut c_void);
    type LuaLLoadBuffer =
        unsafe extern "C" fn(*mut c_void, *const c_char, usize, *const c_char) -> c_int;
    type LuaPCall = unsafe extern "C" fn(*mut c_void, c_int, c_int, c_int) -> c_int;
    type LuaClose = unsafe extern "C" fn(*mut c_void);
    type LuaGetTop = unsafe extern "C" fn(*mut c_void) -> c_int;
    type LuaSetTop = unsafe extern "C" fn(*mut c_void, c_int);
    type LuaType = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type LuaToLString = unsafe extern "C" fn(*mut c_void, c_int, *mut usize) -> *const c_char;
    type LuaToNumber = unsafe extern "C" fn(*mut c_void, c_int) -> f64;
    type LuaToBoolean = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type LuaObjLen = unsafe extern "C" fn(*mut c_void, c_int) -> usize;
    type LuaNext = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type LuaCheckStack = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type LuaPushLString = unsafe extern "C" fn(*mut c_void, *const c_char, usize);
    type LuaPushNumber = unsafe extern "C" fn(*mut c_void, f64);
    type LuaPushBoolean = unsafe extern "C" fn(*mut c_void, c_int);
    type LuaPushNil = unsafe extern "C" fn(*mut c_void);
    type LuaPushCClosure = unsafe extern "C" fn(*mut c_void, LuaCFunction, c_int);
    type LuaSetField = unsafe extern "C" fn(*mut c_void, c_int, *const c_char);
    type LuaGetField = unsafe extern "C" fn(*mut c_void, c_int, *const c_char);
    type LuaGetMetatable = unsafe extern "C" fn(*mut c_void, c_int) -> c_int;
    type LuaCreateTable = unsafe extern "C" fn(*mut c_void, c_int, c_int);
    type LuaRawGetI = unsafe extern "C" fn(*mut c_void, c_int, c_int);
    type LuaRawSetI = unsafe extern "C" fn(*mut c_void, c_int, c_int);

    struct LuaApi {
        newstate: LuaLNewState,
        openlibs: LuaLOpenLibs,
        loadbuffer: LuaLLoadBuffer,
        pcall: LuaPCall,
        close: LuaClose,
        gettop: LuaGetTop,
        settop: LuaSetTop,
        lua_type: LuaType,
        tolstring: LuaToLString,
        tonumber: LuaToNumber,
        toboolean: LuaToBoolean,
        objlen: LuaObjLen,
        next: LuaNext,
        checkstack: LuaCheckStack,
        pushlstring: LuaPushLString,
        pushnumber: LuaPushNumber,
        pushboolean: LuaPushBoolean,
        pushnil: LuaPushNil,
        pushcclosure: LuaPushCClosure,
        setfield: LuaSetField,
        getfield: LuaGetField,
        getmetatable: LuaGetMetatable,
        createtable: LuaCreateTable,
        rawgeti: LuaRawGetI,
        rawseti: LuaRawSetI,
    }

    struct DynamicLib {
        handle: *mut c_void,
    }

    impl DynamicLib {
        fn load_with_altered_search_path(path: &Path) -> Result<Self> {
            let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
            wide.push(0);
            // SAFETY: `wide` is a valid null-terminated UTF-16 path string and `file` is null per Win32 docs.
            let handle = unsafe {
                LoadLibraryExW(
                    wide.as_ptr(),
                    ptr::null_mut(),
                    LOAD_WITH_ALTERED_SEARCH_PATH,
                )
            };
            if handle.is_null() {
                return Err(Error::message(format!(
                    "failed to load {} (Windows error {})",
                    path.display(),
                    io::Error::last_os_error()
                )));
            }
            Ok(Self { handle })
        }

        unsafe fn load_symbol<T: Copy>(&self, name: &CStr) -> Result<T> {
            // SAFETY: `self.handle` is a valid module handle from `LoadLibraryExW` and `name` is null-terminated ASCII.
            let sym = unsafe { GetProcAddress(self.handle, name.as_ptr()) };
            if sym.is_null() {
                return Err(Error::message(format!(
                    "missing Lua symbol {} in lua51.dll",
                    name.to_string_lossy()
                )));
            }
            // SAFETY: caller guarantees `T` matches the exported C ABI function pointer signature for `name`.
            let func = unsafe { std::mem::transmute_copy::<*mut c_void, T>(&sym) };
            Ok(func)
        }
    }

    impl Drop for DynamicLib {
        fn drop(&mut self) {
            if !self.handle.is_null() {
                // SAFETY: `self.handle` is owned by this struct and freed only after the Lua state is closed.
                let _ = unsafe { FreeLibrary(self.handle) };
                self.handle = ptr::null_mut();
            }
        }
    }

    impl LuaApi {
        fn load(lib: &DynamicLib) -> Result<Self> {
            // SAFETY: each symbol name matches the standard Lua 5.1 / LuaJIT 2.1 C ABI signature declared above.
            unsafe {
                Ok(Self {
                    newstate: lib.load_symbol(c"luaL_newstate")?,
                    openlibs: lib.load_symbol(c"luaL_openlibs")?,
                    loadbuffer: lib.load_symbol(c"luaL_loadbuffer")?,
                    pcall: lib.load_symbol(c"lua_pcall")?,
                    close: lib.load_symbol(c"lua_close")?,
                    gettop: lib.load_symbol(c"lua_gettop")?,
                    settop: lib.load_symbol(c"lua_settop")?,
                    lua_type: lib.load_symbol(c"lua_type")?,
                    tolstring: lib.load_symbol(c"lua_tolstring")?,
                    tonumber: lib.load_symbol(c"lua_tonumber")?,
                    toboolean: lib.load_symbol(c"lua_toboolean")?,
                    objlen: lib.load_symbol(c"lua_objlen")?,
                    next: lib.load_symbol(c"lua_next")?,
                    checkstack: lib.load_symbol(c"lua_checkstack")?,
                    pushlstring: lib.load_symbol(c"lua_pushlstring")?,
                    pushnumber: lib.load_symbol(c"lua_pushnumber")?,
                    pushboolean: lib.load_symbol(c"lua_pushboolean")?,
                    pushnil: lib.load_symbol(c"lua_pushnil")?,
                    pushcclosure: lib.load_symbol(c"lua_pushcclosure")?,
                    setfield: lib.load_symbol(c"lua_setfield")?,
                    getfield: lib.load_symbol(c"lua_getfield")?,
                    getmetatable: lib.load_symbol(c"lua_getmetatable")?,
                    createtable: lib.load_symbol(c"lua_createtable")?,
                    rawgeti: lib.load_symbol(c"lua_rawgeti")?,
                    rawseti: lib.load_symbol(c"lua_rawseti")?,
                })
            }
        }
    }

    struct ScratchDir {
        path: PathBuf,
        owned: bool,
    }

    impl ScratchDir {
        fn open(override_dir: Option<&Path>) -> Result<Self> {
            let (path, owned) = match override_dir {
                Some(dir) => (dir.to_path_buf(), false),
                None => {
                    let pid = std::process::id();
                    (
                        std::env::temp_dir().join(format!("wayofexile-pob-worker-{pid}")),
                        true,
                    )
                }
            };
            fs::create_dir_all(&path).map_err(|err| {
                Error::io(format!("creating scratch dir {}", path.display()), err)
            })?;
            Ok(Self { path, owned })
        }
    }

    impl Drop for ScratchDir {
        fn drop(&mut self) {
            if self.owned {
                let _ = fs::remove_dir_all(&self.path);
            }
        }
    }

    struct HostContext {
        runtime_dir: PathBuf,
        scratch_dir: PathBuf,
        started_at: Instant,
        api: *const LuaApi,
    }

    thread_local! {
        static HOST_CTX: RefCell<Option<HostContext>> = const { RefCell::new(None) };
    }

    fn with_ctx<R>(f: impl FnOnce(&HostContext) -> R) -> Option<R> {
        HOST_CTX.with(|slot| slot.borrow().as_ref().map(f))
    }

    unsafe fn push_bytes(api: &LuaApi, state: *mut c_void, bytes: &[u8]) {
        // SAFETY: `bytes` is valid for `bytes.len()` bytes; Lua copies the buffer immediately.
        unsafe {
            (api.pushlstring)(state, bytes.as_ptr().cast::<c_char>(), bytes.len());
        }
    }

    unsafe fn push_err_pair(api: &LuaApi, state: *mut c_void, message: &str) -> c_int {
        // SAFETY: `state` is a valid Lua state passed to a C callback with room for two return values.
        unsafe {
            (api.pushnil)(state);
            push_bytes(api, state, message.as_bytes());
        }
        2
    }

    unsafe fn read_arg_bytes<'a>(
        api: &LuaApi,
        state: *mut c_void,
        index: c_int,
    ) -> Option<&'a [u8]> {
        let mut len = 0_usize;
        // SAFETY: `state` is valid and `len` is initialized; Lua retains the buffer while the arg stays on stack.
        let ptr = unsafe { (api.tolstring)(state, index, &raw mut len) };
        if ptr.is_null() {
            return None;
        }
        // SAFETY: non-null return from `lua_tolstring` points to `len` readable bytes.
        Some(unsafe { slice::from_raw_parts(ptr.cast::<u8>(), len) })
    }

    fn normalize_lexical(path: &Path) -> Option<Vec<String>> {
        let mut parts = Vec::new();
        for component in path.components() {
            match component {
                Component::Prefix(prefix) => {
                    parts.push(prefix.as_os_str().to_string_lossy().to_ascii_lowercase());
                }
                Component::RootDir => parts.push("/".to_owned()),
                Component::CurDir => {}
                Component::ParentDir => return None,
                Component::Normal(name) => {
                    parts.push(name.to_string_lossy().to_ascii_lowercase());
                }
            }
        }
        Some(parts)
    }

    fn is_within_scratch(candidate: &Path, scratch: &Path) -> bool {
        let Some(cand_parts) = normalize_lexical(candidate) else {
            return false;
        };
        let Some(root_parts) = normalize_lexical(scratch) else {
            return false;
        };
        cand_parts.len() >= root_parts.len() && cand_parts[..root_parts.len()] == root_parts[..]
    }

    fn wildcard_match(pattern: &str, name: &str) -> bool {
        let pat: Vec<char> = pattern.to_ascii_lowercase().chars().collect();
        let txt: Vec<char> = name.to_ascii_lowercase().chars().collect();
        let (mut pi, mut ti) = (0_usize, 0_usize);
        let mut star: Option<usize> = None;
        let mut match_pos = 0_usize;
        while ti < txt.len() {
            if pi < pat.len() && (pat[pi] == '?' || pat[pi] == txt[ti]) {
                pi += 1;
                ti += 1;
            } else if pi < pat.len() && pat[pi] == '*' {
                star = Some(pi);
                match_pos = ti;
                pi += 1;
            } else if let Some(star_idx) = star {
                pi = star_idx + 1;
                match_pos += 1;
                ti = match_pos;
            } else {
                return false;
            }
        }
        while pi < pat.len() && pat[pi] == '*' {
            pi += 1;
        }
        pi == pat.len()
    }

    fn split_search_spec(spec: &str) -> (PathBuf, String) {
        if let Some(pos) = spec.rfind(['/', '\\']) {
            let dir = if pos == 0 { &spec[..1] } else { &spec[..pos] };
            let pat = &spec[pos + 1..];
            (PathBuf::from(dir), pat.to_owned())
        } else {
            (PathBuf::from("."), spec.to_owned())
        }
    }

    unsafe extern "C" fn lua_hash(state: *mut c_void) -> c_int {
        let Some(count) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `PobEngine` while callbacks run.
            let api = unsafe { &*ctx.api };
            // SAFETY: `state` is the active Lua state invoking this callback.
            let bytes = unsafe { read_arg_bytes(api, state, 1) }.unwrap_or(&[]);
            let digest = crate::upload::payload_hash(&String::from_utf8_lossy(bytes));
            // SAFETY: `state` is valid and `digest` is readable.
            unsafe { push_bytes(api, state, digest.as_bytes()) };
            1
        }) else {
            return 0;
        };
        count
    }

    fn write_json_string(bytes: &[u8], out: &mut Vec<u8>) {
        if !bytes.is_ascii() && std::str::from_utf8(bytes).is_err() {
            let owned = String::from_utf8_lossy(bytes);
            write_json_string(owned.as_bytes(), out);
            return;
        }
        out.push(b'"');
        let mut start = 0_usize;
        for (idx, &b) in bytes.iter().enumerate() {
            let esc: Option<&[u8]> = match b {
                b'"' => Some(b"\\\""),
                b'\\' => Some(b"\\\\"),
                0x08 => Some(b"\\b"),
                0x0c => Some(b"\\f"),
                b'\n' => Some(b"\\n"),
                b'\r' => Some(b"\\r"),
                b'\t' => Some(b"\\t"),
                0..=0x1f => None,
                _ => continue,
            };
            if start < idx {
                out.extend_from_slice(&bytes[start..idx]);
            }
            if let Some(seq) = esc {
                out.extend_from_slice(seq);
            } else {
                const HEX: &[u8; 16] = b"0123456789abcdef";
                out.extend_from_slice(&[
                    b'\\',
                    b'u',
                    b'0',
                    b'0',
                    HEX[usize::from(b >> 4)],
                    HEX[usize::from(b & 0x0f)],
                ]);
            }
            start = idx + 1;
        }
        if start < bytes.len() {
            out.extend_from_slice(&bytes[start..]);
        }
        out.push(b'"');
    }

    fn write_json_i64(value: i64, out: &mut Vec<u8>) {
        if value == 0 {
            out.push(b'0');
            return;
        }
        let mut buf = [0_u8; 24];
        let mut pos = buf.len();
        let neg = value < 0;
        let mut mag = value.unsigned_abs();
        while mag > 0 {
            pos -= 1;
            buf[pos] = b'0' + (mag % 10) as u8;
            mag /= 10;
        }
        if neg {
            pos -= 1;
            buf[pos] = b'-';
        }
        out.extend_from_slice(&buf[pos..]);
    }

    fn write_json_number(val: f64, out: &mut Vec<u8>) {
        if !val.is_finite() {
            out.extend_from_slice(b"null");
            return;
        }
        if val.to_bits() == 0 || val.to_bits() == (-0.0_f64).to_bits() {
            out.push(b'0');
            return;
        }
        if val.fract() == 0.0 && (-9_007_199_254_740_992.0..=9_007_199_254_740_992.0).contains(&val)
        {
            write_json_i64(val as i64, out);
            return;
        }
        let _ = write!(out, "{val}");
    }

    unsafe fn is_empty_json_object(api: &LuaApi, state: *mut c_void, abs: c_int) -> bool {
        // SAFETY: `state` is valid and `abs` points to a table on stack.
        if unsafe { (api.getmetatable)(state, abs) } == 0 {
            return false;
        }
        // SAFETY: metatable is at stack top; restores stack back to `abs` before returning.
        unsafe {
            (api.getfield)(state, -1, c"__jsontype".as_ptr());
            let is_obj = (api.lua_type)(state, -1) == LUA_TSTRING
                && read_arg_bytes(api, state, -1) == Some(b"object");
            (api.settop)(state, abs);
            is_obj
        }
    }

    unsafe fn encode_lua_value_top(
        api: &LuaApi,
        state: *mut c_void,
        out: &mut Vec<u8>,
        depth: usize,
        extra_rejected: Option<&[serde_json::Value]>,
    ) -> Result<()> {
        // SAFETY: `state` is live and inspects the value at stack top (`abs`).
        let (abs, ty) = unsafe {
            let abs = (api.gettop)(state);
            (abs, (api.lua_type)(state, abs))
        };
        match ty {
            LUA_TNIL => {
                out.extend_from_slice(b"null");
                Ok(())
            }
            LUA_TBOOLEAN => {
                // SAFETY: `abs` is a boolean on stack.
                let flag = unsafe { (api.toboolean)(state, abs) } != 0;
                out.extend_from_slice(if flag { b"true" } else { b"false" });
                Ok(())
            }
            LUA_TNUMBER => {
                // SAFETY: `abs` is a number on stack.
                write_json_number(unsafe { (api.tonumber)(state, abs) }, out);
                Ok(())
            }
            LUA_TSTRING => {
                // SAFETY: `abs` is a string on stack and remains on stack while read.
                let bytes = unsafe { read_arg_bytes(api, state, abs) }.unwrap_or(&[]);
                write_json_string(bytes, out);
                Ok(())
            }
            LUA_TTABLE => {
                // SAFETY: caller holds a live table at `abs`; helper restores stack to `abs`.
                unsafe { encode_lua_table(api, state, abs, out, depth, extra_rejected) }
            }
            other => Err(Error::message(format!(
                "unsupported Lua type {other} in JSON reply"
            ))),
        }
    }

    unsafe fn encode_lua_array_body(
        api: &LuaApi,
        state: *mut c_void,
        abs: c_int,
        obj_len: usize,
        out: &mut Vec<u8>,
        depth: usize,
        extra: &[serde_json::Value],
    ) -> Result<()> {
        out.push(b'[');
        let mut wrote = false;
        for idx in 1..=obj_len {
            if wrote {
                out.push(b',');
            }
            wrote = true;
            let lua_idx = i32::try_from(idx)
                .map_err(|_| Error::message("Lua array exceeded i32 index limit"))?;
            // SAFETY: `abs` is a live table; `settop` restores stack to `abs` after each element.
            let res = unsafe {
                (api.rawgeti)(state, abs, lua_idx);
                let res = encode_lua_value_top(api, state, out, depth + 1, None);
                (api.settop)(state, abs);
                res
            };
            res?;
        }
        for val in extra {
            if wrote {
                out.push(b',');
            }
            wrote = true;
            let encoded = serde_json::to_vec(val)
                .map_err(|err| Error::json("encoding rejected focus value", err))?;
            out.extend_from_slice(&encoded);
        }
        out.push(b']');
        Ok(())
    }

    unsafe fn encode_lua_table(
        api: &LuaApi,
        state: *mut c_void,
        abs: c_int,
        out: &mut Vec<u8>,
        depth: usize,
        extra_rejected: Option<&[serde_json::Value]>,
    ) -> Result<()> {
        if depth > MAX_JSON_DEPTH {
            return Err(Error::message("JSON nesting limit exceeded"));
        }
        // SAFETY: reserves space for `lua_next`, key/value slots, and metatable inspection.
        if unsafe { (api.checkstack)(state, 8) } == 0 {
            return Err(Error::message("Lua stack overflow while encoding JSON"));
        }
        // SAFETY: `abs` is a live table; push initial nil key and advance once to detect emptiness.
        let (obj_len, has_first) = unsafe {
            let obj_len = (api.objlen)(state, abs);
            (api.pushnil)(state);
            (obj_len, (api.next)(state, abs) != 0)
        };
        if !has_first {
            // SAFETY: `abs` is an empty table; stack is already back at `abs`.
            if unsafe { is_empty_json_object(api, state, abs) } {
                out.extend_from_slice(b"{}");
            } else {
                out.extend_from_slice(b"[]");
            }
            return Ok(());
        }
        if obj_len > 0 {
            let max_key = obj_len as f64;
            let mut count = 0_usize;
            let mut pure_array = true;
            loop {
                // SAFETY: key is at `abs + 1` and value is at `abs + 2`; never calls `tolstring` on key.
                let more = unsafe {
                    let kty = (api.lua_type)(state, abs + 1);
                    if kty != LUA_TNUMBER {
                        pure_array = false;
                    } else {
                        let k = (api.tonumber)(state, abs + 1);
                        if !k.is_finite() || k.fract() != 0.0 || k < 1.0 || k > max_key {
                            pure_array = false;
                        } else {
                            count += 1;
                        }
                    }
                    (api.settop)(state, abs + 1);
                    if !pure_array {
                        (api.settop)(state, abs);
                        false
                    } else {
                        (api.next)(state, abs) != 0
                    }
                };
                if !more {
                    break;
                }
            }
            if pure_array && count == obj_len {
                // SAFETY: `abs` is a dense array `1..=obj_len` and stack is at `abs`.
                return unsafe { encode_lua_array_body(api, state, abs, obj_len, out, depth, &[]) };
            }
            // SAFETY: restart iteration from `nil` for the mixed-table object path.
            unsafe {
                (api.settop)(state, abs);
                (api.pushnil)(state);
                if (api.next)(state, abs) == 0 {
                    out.extend_from_slice(b"{}");
                    return Ok(());
                }
            }
        }
        out.push(b'{');
        let mut wrote = false;
        let mut wrote_rejected = false;
        loop {
            if wrote {
                out.push(b',');
            }
            wrote = true;
            // SAFETY: key sits at `abs + 1`, value sits at `abs + 2`; restores stack to `abs + 1` or `abs` on error.
            let step = unsafe {
                let kty = (api.lua_type)(state, abs + 1);
                let is_rejected = match kty {
                    LUA_TSTRING => {
                        let key = read_arg_bytes(api, state, abs + 1).unwrap_or(&[]);
                        write_json_string(key, out);
                        extra_rejected.is_some() && key == b"rejectedFocusSkills"
                    }
                    LUA_TNUMBER => {
                        out.push(b'"');
                        write_json_number((api.tonumber)(state, abs + 1), out);
                        out.push(b'"');
                        false
                    }
                    other => {
                        (api.settop)(state, abs);
                        return Err(Error::message(format!(
                            "unsupported Lua object key type {other}"
                        )));
                    }
                };
                out.push(b':');
                let val_res = if is_rejected {
                    wrote_rejected = true;
                    let extra = extra_rejected.unwrap_or(&[]);
                    if (api.lua_type)(state, abs + 2) == LUA_TTABLE {
                        let len = (api.objlen)(state, abs + 2);
                        encode_lua_array_body(api, state, abs + 2, len, out, depth + 1, extra)
                    } else {
                        encode_lua_value_top(api, state, out, depth + 1, None)
                    }
                } else {
                    encode_lua_value_top(api, state, out, depth + 1, None)
                };
                if let Err(err) = val_res {
                    (api.settop)(state, abs);
                    return Err(err);
                }
                (api.settop)(state, abs + 1);
                (api.next)(state, abs) != 0
            };
            if !step {
                break;
            }
        }
        if !wrote_rejected
            && let Some(extra) = extra_rejected
            && !extra.is_empty()
        {
            if wrote {
                out.push(b',');
            }
            out.extend_from_slice(b"\"rejectedFocusSkills\":[");
            for (idx, val) in extra.iter().enumerate() {
                if idx > 0 {
                    out.push(b',');
                }
                let encoded = serde_json::to_vec(val)
                    .map_err(|err| Error::json("encoding rejected focus value", err))?;
                out.extend_from_slice(&encoded);
            }
            out.push(b']');
        }
        out.push(b'}');
        Ok(())
    }

    unsafe extern "C" fn lua_inflate(state: *mut c_void) -> c_int {
        let Some(result) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine` while callbacks run.
            let api = unsafe { &*ctx.api };
            // SAFETY: `state` is the active Lua state invoking this callback.
            let Some(data) = (unsafe { read_arg_bytes(api, state, 1) }) else {
                // SAFETY: `state` is valid.
                return unsafe { push_err_pair(api, state, "Inflate expects a string") };
            };
            let mut inflated = Vec::new();
            let limit = MAX_INFLATE_BYTES as u64 + 1;
            let read_res = if data.starts_with(&[0x1f, 0x8b]) {
                GzDecoder::new(data).take(limit).read_to_end(&mut inflated)
            } else {
                ZlibDecoder::new(data)
                    .take(limit)
                    .read_to_end(&mut inflated)
            };
            if let Err(err) = read_res {
                // SAFETY: `state` is valid.
                return unsafe { push_err_pair(api, state, &format!("Inflate failed: {err}")) };
            }
            if inflated.len() > MAX_INFLATE_BYTES {
                // SAFETY: `state` is valid.
                return unsafe { push_err_pair(api, state, "Inflate output exceeded 16 MB limit") };
            }
            // SAFETY: `state` is valid and `inflated` is readable.
            unsafe { push_bytes(api, state, &inflated) };
            1
        }) else {
            return 0;
        };
        result
    }

    unsafe extern "C" fn lua_deflate(state: *mut c_void) -> c_int {
        let Some(result) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine` while callbacks run.
            let api = unsafe { &*ctx.api };
            // SAFETY: `state` is the active Lua state invoking this callback.
            let Some(data) = (unsafe { read_arg_bytes(api, state, 1) }) else {
                // SAFETY: `state` is valid.
                return unsafe { push_err_pair(api, state, "Deflate expects a string") };
            };
            // SAFETY: `state` is valid; checks optional second argument type.
            let is_gzip = unsafe {
                (api.gettop)(state) >= 2
                    && (api.lua_type)(state, 2) == LUA_TBOOLEAN
                    && (api.toboolean)(state, 2) != 0
            };
            let encoded = if is_gzip {
                let mut encoder = GzEncoder::new(Vec::new(), Compression::default());
                encoder.write_all(data).and_then(|()| encoder.finish())
            } else {
                let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
                encoder.write_all(data).and_then(|()| encoder.finish())
            };
            match encoded {
                Ok(bytes) => {
                    // SAFETY: `state` is valid and `bytes` is readable.
                    unsafe { push_bytes(api, state, &bytes) };
                    1
                }
                // SAFETY: `state` is valid.
                Err(err) => unsafe { push_err_pair(api, state, &format!("Deflate failed: {err}")) },
            }
        }) else {
            return 0;
        };
        result
    }

    unsafe extern "C" fn lua_time_ms(state: *mut c_void) -> c_int {
        let Some(count) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine`.
            let api = unsafe { &*ctx.api };
            let elapsed = ctx.started_at.elapsed().as_millis() as f64;
            // SAFETY: `state` is valid.
            unsafe { (api.pushnumber)(state, elapsed) };
            1
        }) else {
            return 0;
        };
        count
    }

    unsafe extern "C" fn lua_runtime_dir(state: *mut c_void) -> c_int {
        let Some(count) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine`.
            let api = unsafe { &*ctx.api };
            let text = ctx.runtime_dir.to_string_lossy();
            // SAFETY: `state` is valid.
            unsafe { push_bytes(api, state, text.as_bytes()) };
            1
        }) else {
            return 0;
        };
        count
    }

    unsafe extern "C" fn lua_scratch_dir(state: *mut c_void) -> c_int {
        let Some(count) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine`.
            let api = unsafe { &*ctx.api };
            let text = ctx.scratch_dir.to_string_lossy();
            // SAFETY: `state` is valid.
            unsafe { push_bytes(api, state, text.as_bytes()) };
            1
        }) else {
            return 0;
        };
        count
    }

    unsafe extern "C" fn lua_make_dir(state: *mut c_void) -> c_int {
        let Some(count) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine`.
            let api = unsafe { &*ctx.api };
            // SAFETY: `state` is valid.
            let Some(raw) = (unsafe { read_arg_bytes(api, state, 1) }) else {
                // SAFETY: `state` is valid.
                return unsafe { push_err_pair(api, state, "MakeDir expects a path string") };
            };
            let raw_text = String::from_utf8_lossy(raw);
            let target = PathBuf::from(raw_text.as_ref());
            if !is_within_scratch(&target, &ctx.scratch_dir) {
                // SAFETY: `state` is valid.
                return unsafe {
                    push_err_pair(
                        api,
                        state,
                        "MakeDir blocked outside worker scratch directory",
                    )
                };
            }
            match fs::create_dir_all(&target) {
                Ok(()) => {
                    // SAFETY: `state` is valid.
                    unsafe { (api.pushboolean)(state, 1) };
                    1
                }
                // SAFETY: `state` is valid.
                Err(err) => unsafe { push_err_pair(api, state, &format!("MakeDir failed: {err}")) },
            }
        }) else {
            return 0;
        };
        count
    }

    unsafe extern "C" fn lua_list_dir(state: *mut c_void) -> c_int {
        let Some(count) = with_ctx(|ctx| {
            // SAFETY: `ctx.api` points to the live `LuaApi` owned by `LuaEngine`.
            let api = unsafe { &*ctx.api };
            // SAFETY: `state` is valid.
            let Some(raw) = (unsafe { read_arg_bytes(api, state, 1) }) else {
                // SAFETY: `state` is valid.
                unsafe { (api.pushnil)(state) };
                return 1;
            };
            // SAFETY: `state` is valid.
            let dirs_only = unsafe {
                (api.gettop)(state) >= 2
                    && (api.lua_type)(state, 2) == LUA_TBOOLEAN
                    && (api.toboolean)(state, 2) != 0
            };
            let spec = String::from_utf8_lossy(raw);
            let (dir, pattern) = split_search_spec(spec.as_ref());
            let Ok(read_dir) = fs::read_dir(&dir) else {
                // SAFETY: `state` is valid.
                unsafe { (api.pushnil)(state) };
                return 1;
            };
            let mut entries = Vec::new();
            for item in read_dir.flatten() {
                let name = item.file_name().to_string_lossy().into_owned();
                if !wildcard_match(&pattern, &name) {
                    continue;
                }
                let Ok(meta) = item.metadata() else {
                    continue;
                };
                if meta.is_dir() != dirs_only {
                    continue;
                }
                let modified = meta
                    .modified()
                    .ok()
                    .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                    .map_or(0.0, |dur| dur.as_secs_f64());
                let full_path = item.path().to_string_lossy().replace('\\', "/");
                entries.push((name, full_path, modified));
            }
            entries.sort_by(|left, right| left.0.cmp(&right.0));
            // SAFETY: `state` is valid; pushes one array table with `{name, fullPath, modified}` rows.
            unsafe {
                (api.createtable)(state, i32::try_from(entries.len()).unwrap_or(0), 0);
                for (index, (name, full_path, modified)) in entries.into_iter().enumerate() {
                    (api.createtable)(state, 0, 3);
                    push_bytes(api, state, name.as_bytes());
                    (api.setfield)(state, -2, c"name".as_ptr());
                    push_bytes(api, state, full_path.as_bytes());
                    (api.setfield)(state, -2, c"fullPath".as_ptr());
                    (api.pushnumber)(state, modified);
                    (api.setfield)(state, -2, c"modified".as_ptr());
                    (api.rawseti)(state, -2, i32::try_from(index + 1).unwrap_or(1));
                }
            }
            1
        }) else {
            return 0;
        };
        count
    }

    static LOAD_SEQUENCE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

    pub struct PobEngine {
        _scratch: ScratchDir,
        state: *mut c_void,
        api: Box<LuaApi>,
        _lib: DynamicLib,
        runtime_version: String,
        boot_ms: u64,
        loaded: bool,
        rejected_focus: Vec<serde_json::Value>,
    }

    impl Drop for PobEngine {
        fn drop(&mut self) {
            if !self.state.is_null() {
                // SAFETY: `self.state` is owned by this struct and closed before `_lib` drops.
                unsafe { (self.api.close)(self.state) };
                self.state = ptr::null_mut();
            }
            HOST_CTX.with(|slot| {
                *slot.borrow_mut() = None;
            });
        }
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct PingReply {
        ok: bool,
        #[serde(default)]
        runtime_version: String,
        #[serde(default)]
        error: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct LoadReply {
        ok: bool,
        #[serde(default)]
        runtime_version: String,
        #[serde(default)]
        calc: Option<PobCalcSummary>,
        #[serde(default)]
        advice_meta: Option<AdviceLoadMeta>,
        #[serde(default)]
        error: Option<String>,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct CompareReply {
        ok: bool,
        #[serde(default)]
        delta: Option<RawItemDelta>,
        #[serde(default)]
        error: Option<String>,
    }

    fn strip_verbatim_prefix(path: &Path) -> PathBuf {
        let text = path.to_string_lossy();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            PathBuf::from(format!(r"\\{rest}"))
        } else if let Some(rest) = text.strip_prefix(r"\\?\") {
            PathBuf::from(rest)
        } else {
            path.to_path_buf()
        }
    }

    impl PobEngine {
        pub fn start(runtime_dir: &Path, scratch_dir: Option<&Path>) -> Result<Self> {
            let started_at = Instant::now();
            let raw_runtime = fs::canonicalize(runtime_dir).map_err(|err| {
                Error::io(
                    format!("resolving PoB2 runtime dir {}", runtime_dir.display()),
                    err,
                )
            })?;
            let canonical_runtime = strip_verbatim_prefix(&raw_runtime);
            let dll_path = canonical_runtime.join("lua51.dll");
            let lib = DynamicLib::load_with_altered_search_path(&dll_path)?;
            let api = Box::new(LuaApi::load(&lib)?);
            let scratch = ScratchDir::open(scratch_dir)?;
            std::env::set_current_dir(&canonical_runtime).map_err(|err| {
                Error::io(
                    format!("switching cwd to {}", canonical_runtime.display()),
                    err,
                )
            })?;
            // SAFETY: `api.newstate` returns a fresh Lua state or null on OOM.
            let state = unsafe { (api.newstate)() };
            if state.is_null() {
                return Err(Error::message("luaL_newstate returned null"));
            }
            // SAFETY: `state` is a newly created valid Lua state.
            unsafe { (api.openlibs)(state) };
            let api_ptr: *const LuaApi = &*api;
            let clean_scratch = strip_verbatim_prefix(&scratch.path);
            HOST_CTX.with(|slot| {
                *slot.borrow_mut() = Some(HostContext {
                    runtime_dir: canonical_runtime,
                    scratch_dir: clean_scratch,
                    started_at,
                    api: api_ptr,
                });
            });
            let mut engine = Self {
                _scratch: scratch,
                state,
                api,
                _lib: lib,
                runtime_version: "?".to_owned(),
                boot_ms: 0,
                loaded: false,
                rejected_focus: Vec::new(),
            };
            engine.register_global(c"__woex_inflate", lua_inflate);
            engine.register_global(c"__woex_deflate", lua_deflate);
            engine.register_global(c"__woex_time_ms", lua_time_ms);
            engine.register_global(c"__woex_runtime_dir", lua_runtime_dir);
            engine.register_global(c"__woex_scratch_dir", lua_scratch_dir);
            engine.register_global(c"__woex_make_dir", lua_make_dir);
            engine.register_global(c"__woex_list_dir", lua_list_dir);
            engine.register_global(c"__woex_hash", lua_hash);
            engine.exec_chunk(HARNESS_LUA, c"=pob_harness.lua")?;
            engine.exec_chunk(ADVISOR_LUA, c"=pob_advisor.lua")?;
            let ping_json = engine.call_json_fn(c"__woex_ping", None)?;
            let ping: PingReply = serde_json::from_str(&ping_json)
                .map_err(|err| Error::json("parsing PoB2 ping reply", err))?;
            if !ping.ok {
                return Err(Error::message(
                    ping.error.unwrap_or_else(|| "PoB2 ping failed".to_owned()),
                ));
            }
            engine.runtime_version = ping.runtime_version;
            engine.boot_ms = u64::try_from(started_at.elapsed().as_millis()).unwrap_or(u64::MAX);
            Ok(engine)
        }

        fn register_global(&self, name: &CStr, func: LuaCFunction) {
            // SAFETY: `self.state` is live and `name` is a null-terminated global identifier.
            unsafe {
                (self.api.pushcclosure)(self.state, func, 0);
                (self.api.setfield)(self.state, LUA_GLOBALSINDEX, name.as_ptr());
            }
        }

        fn pop_error_message(&self) -> String {
            // SAFETY: inspects the top error slot of the live Lua state.
            let msg = unsafe {
                read_arg_bytes(&self.api, self.state, -1)
                    .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                    .unwrap_or_else(|| "unknown Lua error".to_owned())
            };
            // SAFETY: resets Lua stack depth back to zero cleanly after reading the error.
            unsafe { (self.api.settop)(self.state, 0) };
            msg
        }

        fn exec_chunk(&self, source: &str, name: &CStr) -> Result<()> {
            // SAFETY: `source` is valid for `source.len()` bytes and `self.state` is live.
            let load_status = unsafe {
                (self.api.loadbuffer)(
                    self.state,
                    source.as_ptr().cast::<c_char>(),
                    source.len(),
                    name.as_ptr(),
                )
            };
            if load_status != 0 {
                return Err(Error::message(format!(
                    "Lua load error: {}",
                    self.pop_error_message()
                )));
            }
            // SAFETY: chunk function sits at top of stack with 0 args and 0 expected results.
            let call_status = unsafe { (self.api.pcall)(self.state, 0, 0, 0) };
            if call_status != 0 {
                return Err(Error::message(self.pop_error_message()));
            }
            Ok(())
        }

        fn call_json_fn(&self, fn_name: &CStr, arg_json: Option<&str>) -> Result<String> {
            // SAFETY: `self.state` is live; stack is restored to 0 on every exit path.
            unsafe { (self.api.settop)(self.state, 0) };
            // SAFETY: pushes global function by null-terminated name.
            unsafe { (self.api.getfield)(self.state, LUA_GLOBALSINDEX, fn_name.as_ptr()) };
            let nargs = if let Some(payload) = arg_json {
                // SAFETY: `payload` bytes are copied by Lua immediately.
                unsafe { push_bytes(&self.api, self.state, payload.as_bytes()) };
                1
            } else {
                0
            };
            // SAFETY: invokes the Lua function with `nargs` args and 1 JSON string result.
            let status = unsafe { (self.api.pcall)(self.state, nargs, 1, 0) };
            if status != 0 {
                return Err(Error::message(self.pop_error_message()));
            }
            // SAFETY: reads the string result at stack top and clears stack.
            let text = unsafe {
                if (self.api.lua_type)(self.state, -1) != LUA_TSTRING {
                    (self.api.settop)(self.state, 0);
                    return Err(Error::message(format!(
                        "{} did not return a JSON string",
                        fn_name.to_string_lossy()
                    )));
                }
                let out = read_arg_bytes(&self.api, self.state, -1)
                    .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                    .unwrap_or_default();
                (self.api.settop)(self.state, 0);
                out
            };
            Ok(text)
        }

        pub fn load_build(
            &mut self,
            xml: &str,
            source: &str,
            options: &PobCalcOptions,
            advice_options: &AdviceLoadOptions,
            equipment: Option<&crate::pob_calc::EquipmentLoad>,
        ) -> Result<(PobCalcSummary, Option<AdviceLoadMeta>)> {
            let boss_mode = normalize_boss_mode(&options.boss_mode);
            let req = serde_json::json!({
                "xml": xml,
                "level": advice_options.level,
                "buildToken": format!("{}-{}-{}", std::process::id(), crate::pob_calc::now_ms(), LOAD_SEQUENCE.fetch_add(1, std::sync::atomic::Ordering::Relaxed)),
                "source": source,
                "weaponSet": options.weapon_set,
                "skillGroup": options.skill_group,
                "bossMode": boss_mode,
                "adviceMode": advice_options.advice_mode,
                "equipment": equipment,
                "slow": advice_options.slow,
                "focusSkills": advice_options.focus_skills,
                "conditions": advice_options.conditions,
                "rejectedConditions": advice_options.rejected_conditions,
                "passiveDelta": advice_options.passive_delta,
            });
            let req_json = serde_json::to_string(&req)
                .map_err(|err| Error::json("encoding load request", err))?;
            let resp_json = self.call_json_fn(c"__woex_load_build", Some(&req_json))?;
            let mut reply: LoadReply = serde_json::from_str(&resp_json)
                .map_err(|err| Error::json("parsing PoB2 load reply", err))?;
            if !reply.ok {
                return Err(Error::message(
                    reply
                        .error
                        .unwrap_or_else(|| "PoB2 build load failed".to_owned()),
                ));
            }
            if !reply.runtime_version.is_empty() {
                self.runtime_version = reply.runtime_version;
            }
            let raw_summary = reply
                .calc
                .ok_or_else(|| Error::message("PoB2 load reply missing calc summary"))?;
            let summary = sanitize_summary(raw_summary);
            self.rejected_focus
                .clone_from(&advice_options.rejected_focus_skills);
            if let Some(meta) = &mut reply.advice_meta {
                meta.rejected_focus_skills
                    .extend_from_slice(&self.rejected_focus);
            }
            self.loaded = true;
            Ok((summary, reply.advice_meta))
        }

        pub fn advise_json(
            &self,
            section: AdviceSection,
            cursor: usize,
            build_token: Option<&str>,
            interactive: bool,
            out: &mut Vec<u8>,
        ) -> Result<()> {
            if !self.loaded {
                return Err(Error::message("no PoB2 build is loaded"));
            }
            let token = build_token.unwrap_or("");
            let req = serde_json::json!({
                "section": section.as_str(),
                "cursor": cursor,
                "buildToken": token,
                "interactive": interactive,
            });
            let req_json = serde_json::to_string(&req)
                .map_err(|err| Error::json("encoding advise request", err))?;
            // SAFETY: `self.state` is live; invokes `__woex_advise(req_json)` and cleans stack on every exit path.
            unsafe {
                (self.api.settop)(self.state, 0);
                (self.api.getfield)(self.state, LUA_GLOBALSINDEX, c"__woex_advise".as_ptr());
                push_bytes(&self.api, self.state, req_json.as_bytes());
                if (self.api.pcall)(self.state, 1, 1, 0) != 0 {
                    return Err(Error::message(self.pop_error_message()));
                }
                if (self.api.lua_type)(self.state, -1) != LUA_TTABLE {
                    (self.api.settop)(self.state, 0);
                    return Err(Error::message("__woex_advise did not return a table"));
                }
                (self.api.getfield)(self.state, -1, c"ok".as_ptr());
                let ok = (self.api.toboolean)(self.state, -1) != 0;
                (self.api.settop)(self.state, 1);
                if !ok {
                    (self.api.getfield)(self.state, 1, c"error".as_ptr());
                    let msg = read_arg_bytes(&self.api, self.state, -1)
                        .map(|bytes| String::from_utf8_lossy(bytes).into_owned())
                        .unwrap_or_else(|| "PoB2 advise failed".to_owned());
                    (self.api.settop)(self.state, 0);
                    return Err(Error::message(msg));
                }
                (self.api.getfield)(self.state, 1, c"advice".as_ptr());
                if (self.api.lua_type)(self.state, -1) != LUA_TTABLE {
                    (self.api.settop)(self.state, 0);
                    return Err(Error::message("PoB2 advise reply missing advice payload"));
                }
                let res = encode_lua_table(
                    &self.api,
                    self.state,
                    2,
                    out,
                    0,
                    Some(self.rejected_focus.as_slice()),
                );
                (self.api.settop)(self.state, 0);
                res
            }
        }

        pub fn advise(
            &self,
            section: AdviceSection,
            cursor: usize,
            build_token: Option<&str>,
            interactive: bool,
        ) -> Result<AdviceResponse> {
            let mut resp_json = Vec::with_capacity(64 * 1024);
            self.advise_json(section, cursor, build_token, interactive, &mut resp_json)?;
            let mut advice: AdviceResponse = serde_json::from_slice(&resp_json)
                .map_err(|err| Error::json("parsing PoB2 advise reply", err))?;
            advice.baseline = sanitize_baseline(advice.baseline);
            Ok(advice)
        }

        pub fn compare_item(&self, raw_text: &str) -> Result<PobItemImpact> {
            if !self.loaded {
                return Err(Error::message("no PoB2 build is loaded"));
            }
            let req = serde_json::json!({ "rawText": raw_text });
            let req_json = serde_json::to_string(&req)
                .map_err(|err| Error::json("encoding compare request", err))?;
            let resp_json = self.call_json_fn(c"__woex_compare_item", Some(&req_json))?;
            let reply: CompareReply = serde_json::from_str(&resp_json)
                .map_err(|err| Error::json("parsing PoB2 compare reply", err))?;
            if !reply.ok {
                return Err(Error::message(
                    reply
                        .error
                        .unwrap_or_else(|| "PoB2 item compare failed".to_owned()),
                ));
            }
            let raw_delta = reply
                .delta
                .ok_or_else(|| Error::message("PoB2 compare reply missing delta"))?;
            Ok(classify_item_impact(raw_delta))
        }
    }

    pub fn run_worker_stdio(runtime_dir: &Path, scratch_dir: Option<&Path>) -> Result<()> {
        let mut engine = PobEngine::start(runtime_dir, scratch_dir)?;
        let stdin = io::stdin();
        let mut stdout = io::stdout();
        let mut advice_buf = Vec::with_capacity(128 * 1024);
        let mut prefix_buf = Vec::with_capacity(256);
        for line_res in stdin.lock().lines() {
            let line = line_res.map_err(|err| Error::io("reading worker stdin", err))?;
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            let request: WorkerRequest = match serde_json::from_str(trimmed) {
                Ok(req) => req,
                Err(err) => {
                    write_response(
                        &mut stdout,
                        &WorkerResponse::err(format!("invalid request: {err}")),
                    )?;
                    continue;
                }
            };
            let started = Instant::now();
            match request {
                WorkerRequest::Ping => {
                    write_response(
                        &mut stdout,
                        &WorkerResponse {
                            ok: true,
                            error: None,
                            runtime_version: Some(engine.runtime_version.clone()),
                            calc: None,
                            compare: None,
                            advice_meta: None,
                            advice: None,
                            boot_ms: Some(engine.boot_ms),
                            elapsed_ms: Some(
                                u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                            ),
                        },
                    )?;
                }
                WorkerRequest::Load {
                    xml,
                    level,
                    source,
                    weapon_set,
                    skill_group,
                    boss_mode,
                    advice_mode,
                    equipment,
                    slow,
                    focus_skills,
                    conditions,
                    passive_delta,
                } => {
                    let options = PobCalcOptions {
                        skill_group,
                        weapon_set,
                        boss_mode,
                    };
                    let advice_options = WorkerRequest::advice_options(
                        advice_mode,
                        level,
                        slow,
                        focus_skills,
                        conditions,
                        *passive_delta,
                    );
                    let resp = match engine.load_build(
                        &xml,
                        &source,
                        &options,
                        &advice_options,
                        equipment.as_deref(),
                    ) {
                        Ok((calc, advice_meta)) => WorkerResponse {
                            ok: true,
                            error: None,
                            runtime_version: Some(engine.runtime_version.clone()),
                            calc: Some(calc),
                            compare: None,
                            advice_meta,
                            advice: None,
                            boot_ms: Some(engine.boot_ms),
                            elapsed_ms: Some(
                                u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                            ),
                        },
                        Err(err) => WorkerResponse::err(err.to_string()),
                    };
                    write_response(&mut stdout, &resp)?;
                }
                WorkerRequest::CompareItem { raw_text } => {
                    let resp = match engine.compare_item(&raw_text) {
                        Ok(compare) => WorkerResponse {
                            ok: true,
                            error: None,
                            runtime_version: Some(engine.runtime_version.clone()),
                            calc: None,
                            compare: Some(compare),
                            advice_meta: None,
                            advice: None,
                            boot_ms: Some(engine.boot_ms),
                            elapsed_ms: Some(
                                u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX),
                            ),
                        },
                        Err(err) => WorkerResponse::err(err.to_string()),
                    };
                    write_response(&mut stdout, &resp)?;
                }
                WorkerRequest::Advise {
                    section,
                    cursor,
                    build_token,
                    interactive,
                } => {
                    advice_buf.clear();
                    match engine.advise_json(
                        section,
                        cursor,
                        build_token.as_deref(),
                        interactive,
                        &mut advice_buf,
                    ) {
                        Ok(()) => {
                            let elapsed_ms =
                                u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
                            write_advise_response(
                                &mut stdout,
                                &engine.runtime_version,
                                engine.boot_ms,
                                elapsed_ms,
                                &advice_buf,
                                &mut prefix_buf,
                            )?;
                        }
                        Err(err) => {
                            write_response(&mut stdout, &WorkerResponse::err(err.to_string()))?;
                        }
                    }
                }
                WorkerRequest::Quit => {
                    write_response(
                        &mut stdout,
                        &WorkerResponse {
                            ok: true,
                            error: None,
                            runtime_version: Some(engine.runtime_version.clone()),
                            calc: None,
                            compare: None,
                            advice_meta: None,
                            advice: None,
                            boot_ms: Some(engine.boot_ms),
                            elapsed_ms: Some(0),
                        },
                    )?;
                    break;
                }
            }
        }
        Ok(())
    }

    fn write_advise_response(
        stdout: &mut io::Stdout,
        runtime_version: &str,
        boot_ms: u64,
        elapsed_ms: u64,
        advice_json: &[u8],
        prefix: &mut Vec<u8>,
    ) -> Result<()> {
        prefix.clear();
        prefix.extend_from_slice(b"{\"ok\":true,\"runtimeVersion\":");
        write_json_string(runtime_version.as_bytes(), prefix);
        prefix.extend_from_slice(b",\"bootMs\":");
        let _ = write!(prefix, "{boot_ms}");
        prefix.extend_from_slice(b",\"elapsedMs\":");
        let _ = write!(prefix, "{elapsed_ms}");
        prefix.extend_from_slice(b",\"advice\":");
        let mut out = stdout.lock();
        out.write_all(prefix)
            .and_then(|()| out.write_all(advice_json))
            .and_then(|()| out.write_all(b"}\n"))
            .and_then(|()| out.flush())
            .map_err(|err| Error::io("writing worker stdout", err))
    }

    fn write_response(stdout: &mut io::Stdout, response: &WorkerResponse) -> Result<()> {
        let json = serde_json::to_string(response)
            .map_err(|err| Error::json("encoding worker response", err))?;
        writeln!(stdout, "{json}").map_err(|err| Error::io("writing worker stdout", err))?;
        stdout
            .flush()
            .map_err(|err| Error::io("flushing worker stdout", err))?;
        Ok(())
    }

    pub fn calc_once(
        runtime_dir: &Path,
        xml: &str,
        source: &str,
        options: &PobCalcOptions,
        compare_item_text: Option<&str>,
    ) -> Result<PobCalcOutput> {
        let mut engine = PobEngine::start(runtime_dir, None)?;
        let calc_start = Instant::now();
        let (calc, _) =
            engine.load_build(xml, source, options, &AdviceLoadOptions::default(), None)?;
        let calc_ms = u64::try_from(calc_start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let (compare, compare_ms) = if let Some(item_text) = compare_item_text {
            let cmp_start = Instant::now();
            let impact = engine.compare_item(item_text)?;
            let elapsed = u64::try_from(cmp_start.elapsed().as_millis()).unwrap_or(u64::MAX);
            (Some(impact), Some(elapsed))
        } else {
            (None, None)
        };
        Ok(PobCalcOutput {
            runtime_version: engine.runtime_version.clone(),
            boot_ms: engine.boot_ms,
            calc_ms,
            compare_ms,
            calc,
            compare,
        })
    }

    pub fn advise_once(
        runtime_dir: &Path,
        request: &PobAdviceRequest<'_>,
    ) -> Result<PobAdviceOutput> {
        let mut engine = PobEngine::start(runtime_dir, None)?;
        let load_start = Instant::now();
        let mut load_opts = request.advice_options.clone();
        load_opts.advice_mode = true;
        let (_, maybe_meta) = engine.load_build(
            request.xml,
            request.source,
            request.options,
            &load_opts,
            None,
        )?;
        let load_ms = u64::try_from(load_start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let meta = maybe_meta.unwrap_or_default();
        let build_token = meta.build_token.clone();
        let advise_start = Instant::now();
        let mut cursor = 0_usize;
        let mut all_rows = Vec::new();
        let mut chunks = 0_usize;
        let mut total_calcs = 0_usize;
        let mut total_dropped_legality = 0_usize;
        let mut section_note: Option<String> = None;
        let mut max_chunk_ms = 0_u64;
        let mut final_resp: AdviceResponse = loop {
            let chunk_start = Instant::now();
            let mut resp = engine.advise(request.section, cursor, Some(&build_token), false)?;
            let chunk_ms = u64::try_from(chunk_start.elapsed().as_millis())
                .unwrap_or(u64::MAX)
                .max(resp.elapsed_ms);
            max_chunk_ms = max_chunk_ms.max(chunk_ms);
            chunks += 1;
            total_calcs += resp.calcs;
            total_dropped_legality += resp.dropped_legality;
            if section_note.is_none() && resp.section_note.is_some() {
                section_note = resp.section_note.take();
            }
            all_rows.append(&mut resp.rows);
            let done = resp.done;
            let next = resp.next_cursor;
            if done {
                break resp;
            }
            let Some(next_cursor) = next else {
                break resp;
            };
            if next_cursor <= cursor {
                return Err(Error::message(format!(
                    "advisor cursor did not advance for section {} (cursor={cursor})",
                    request.section
                )));
            }
            cursor = next_cursor;
        };
        let total_ms = u64::try_from(advise_start.elapsed().as_millis()).unwrap_or(u64::MAX);
        let (ranked, conditional_rows, unmeasured_rows) = partition_and_rank_rows(
            request.section,
            all_rows,
            request.objective,
            &final_resp.baseline,
            &DeathTypeCounts::default(),
            request.prices,
        );
        final_resp.rows = ranked;
        final_resp.conditional_rows = conditional_rows;
        final_resp.unmeasured_rows = unmeasured_rows;
        final_resp.section_note = section_note;
        final_resp.dropped_legality = total_dropped_legality;
        final_resp.objective = Some(request.objective);
        final_resp.next_cursor = None;
        final_resp.done = true;
        final_resp.calcs = total_calcs;
        final_resp.elapsed_ms = total_ms;
        Ok(PobAdviceOutput {
            boot_ms: engine.boot_ms,
            load_ms,
            total_ms,
            max_chunk_ms,
            chunks,
            total_calcs,
            response: final_resp,
            meta,
        })
    }
}

#[cfg(not(windows))]
mod platform {
    use std::path::Path;

    use crate::error::{Error, Result};
    use crate::model::PobCalcOptions;

    use super::{PobAdviceOutput, PobAdviceRequest, PobCalcOutput};

    pub fn run_worker_stdio(_runtime_dir: &Path, _scratch_dir: Option<&Path>) -> Result<()> {
        Err(Error::message(
            "PoB2 LuaJIT runtime loading is only supported on Windows.",
        ))
    }

    pub fn calc_once(
        _runtime_dir: &Path,
        _xml: &str,
        _source: &str,
        _options: &PobCalcOptions,
        _compare_item_text: Option<&str>,
    ) -> Result<PobCalcOutput> {
        Err(Error::message(
            "PoB2 LuaJIT runtime loading is only supported on Windows.",
        ))
    }

    pub fn advise_once(
        _runtime_dir: &Path,
        _request: &PobAdviceRequest<'_>,
    ) -> Result<PobAdviceOutput> {
        Err(Error::message(
            "PoB2 LuaJIT runtime loading is only supported on Windows.",
        ))
    }
}

pub fn run_worker_stdio(runtime_dir: &Path, scratch_dir: Option<&Path>) -> Result<()> {
    platform::run_worker_stdio(runtime_dir, scratch_dir)
}

pub fn calc_once(
    runtime_dir: &Path,
    xml: &str,
    source: &str,
    options: &PobCalcOptions,
    compare_item_text: Option<&str>,
) -> Result<PobCalcOutput> {
    platform::calc_once(runtime_dir, xml, source, options, compare_item_text)
}

pub fn advise_once(runtime_dir: &Path, request: &PobAdviceRequest<'_>) -> Result<PobAdviceOutput> {
    platform::advise_once(runtime_dir, request)
}
