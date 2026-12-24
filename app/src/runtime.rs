use serde::Serialize;

#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeStats {
    pub cpu_percent: f32,
    pub memory_bytes: u64,
    pub virtual_bytes: u64,
    pub threads: u32,
    pub uptime_secs: u64,
    pub read_bytes: u64,
    pub write_bytes: u64,
}

#[cfg(windows)]
mod imp {
    use std::collections::{HashMap, HashSet, VecDeque};
    use std::mem;
    use std::sync::Mutex;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME, HANDLE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::ProcessStatus::{
        K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS, PROCESS_MEMORY_COUNTERS_EX2,
    };
    use windows_sys::Win32::System::Threading::{
        GetCurrentProcess, GetCurrentProcessId, GetProcessIoCounters, GetProcessTimes, IO_COUNTERS,
        OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use super::RuntimeStats;

    type CpuSampleMap = HashMap<(u32, u64), Duration>;

    static LAST_CPU: Mutex<Option<(Instant, CpuSampleMap)>> = Mutex::new(None);

    const FILETIME_TICKS_BEFORE_UNIX_EPOCH: u64 = 116_444_736_000_000_000;

    struct OwnedHandle(HANDLE);

    impl Drop for OwnedHandle {
        fn drop(&mut self) {
            if !self.0.is_null() && self.0 != INVALID_HANDLE_VALUE {
                // SAFETY: OwnedHandle exclusively owns a valid Win32 handle returned by OpenProcess or CreateToolhelp32Snapshot.
                unsafe { CloseHandle(self.0) };
            }
        }
    }

    fn intervals(time: FILETIME) -> u64 {
        (u64::from(time.dwHighDateTime) << 32) | u64::from(time.dwLowDateTime)
    }

    fn process_times(handle: HANDLE) -> Option<(u64, Duration, Duration)> {
        let zero = FILETIME {
            dwLowDateTime: 0,
            dwHighDateTime: 0,
        };
        let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
        // SAFETY: handle is valid for PROCESS_QUERY_LIMITED_INFORMATION and every out parameter points to a live FILETIME.
        let ok =
            unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
        if ok == 0 {
            return None;
        }
        let created_ticks = intervals(created);
        let cpu = Duration::from_nanos(
            intervals(kernel)
                .saturating_add(intervals(user))
                .saturating_mul(100),
        );
        let started_unix = Duration::from_nanos(
            created_ticks
                .saturating_sub(FILETIME_TICKS_BEFORE_UNIX_EPOCH)
                .saturating_mul(100),
        );
        let now_unix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default();
        Some((created_ticks, cpu, now_unix.saturating_sub(started_unix)))
    }

    fn process_memory(handle: HANDLE) -> (u64, u64) {
        // SAFETY: PROCESS_MEMORY_COUNTERS_EX2 is plain integer fields, begins with PROCESS_MEMORY_COUNTERS and cb equals its byte size.
        let (ok, counters) = unsafe {
            let mut counters: PROCESS_MEMORY_COUNTERS_EX2 = mem::zeroed();
            counters.cb = mem::size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
            let ok = K32GetProcessMemoryInfo(handle, (&raw mut counters).cast(), counters.cb);
            (ok, counters)
        };
        if ok != 0 && counters.PrivateWorkingSetSize > 0 {
            return (
                counters.PrivateWorkingSetSize as u64,
                counters.PagefileUsage as u64,
            );
        }
        // SAFETY: PROCESS_MEMORY_COUNTERS is plain integer fields and cb equals its byte size.
        let (ok, counters) = unsafe {
            let mut counters: PROCESS_MEMORY_COUNTERS = mem::zeroed();
            counters.cb = mem::size_of::<PROCESS_MEMORY_COUNTERS>() as u32;
            let ok = K32GetProcessMemoryInfo(handle, &mut counters, counters.cb);
            (ok, counters)
        };
        if ok == 0 {
            return (0, 0);
        }
        (
            counters.WorkingSetSize.min(counters.PagefileUsage) as u64,
            counters.PagefileUsage as u64,
        )
    }

    fn process_io(handle: HANDLE) -> (u64, u64) {
        // SAFETY: IO_COUNTERS is plain integer fields.
        let mut counters: IO_COUNTERS = unsafe { mem::zeroed() };
        // SAFETY: handle is valid for PROCESS_QUERY_LIMITED_INFORMATION and counters is a live IO_COUNTERS struct.
        let ok = unsafe { GetProcessIoCounters(handle, &mut counters) };
        if ok == 0 {
            return (0, 0);
        }
        (counters.ReadTransferCount, counters.WriteTransferCount)
    }

    fn snapshot_tree(root_pid: u32) -> (u32, Vec<(u32, u32)>) {
        // SAFETY: CreateToolhelp32Snapshot takes plain flags and returns a handle or INVALID_HANDLE_VALUE.
        let raw = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if raw == INVALID_HANDLE_VALUE || raw.is_null() {
            return (0, Vec::new());
        }
        let _snap = OwnedHandle(raw);

        // SAFETY: PROCESSENTRY32W is plain integers and a UTF-16 array; dwSize is set before calling Process32FirstW.
        let mut entry: PROCESSENTRY32W = unsafe { mem::zeroed() };
        entry.dwSize = mem::size_of::<PROCESSENTRY32W>() as u32;
        // SAFETY: raw is a valid process snapshot handle and entry has dwSize initialized.
        if unsafe { Process32FirstW(raw, &mut entry) } == 0 {
            return (0, Vec::new());
        }

        let mut root_threads = 0_u32;
        let mut children_by_parent: HashMap<u32, Vec<(u32, u32)>> = HashMap::new();
        loop {
            let pid = entry.th32ProcessID;
            let ppid = entry.th32ParentProcessID;
            let threads = entry.cntThreads;
            if pid == root_pid {
                root_threads = threads;
            } else if pid != 0 && ppid != 0 {
                children_by_parent
                    .entry(ppid)
                    .or_default()
                    .push((pid, threads));
            }
            // SAFETY: raw is a valid process snapshot handle and entry has dwSize initialized.
            if unsafe { Process32NextW(raw, &mut entry) } == 0 {
                break;
            }
        }

        let mut seen = HashSet::from([root_pid]);
        let mut queue = VecDeque::from([root_pid]);
        let mut descendants = Vec::new();
        while let Some(parent) = queue.pop_front() {
            if let Some(kids) = children_by_parent.get(&parent) {
                for &(child_pid, child_threads) in kids {
                    if seen.insert(child_pid) {
                        descendants.push((child_pid, child_threads));
                        queue.push_back(child_pid);
                    }
                }
            }
        }
        (root_threads, descendants)
    }

    fn cpu_percent(now: Instant, current: CpuSampleMap) -> f32 {
        if current.is_empty() {
            return 0.0;
        }
        let Ok(mut last) = LAST_CPU.lock() else {
            return 0.0;
        };
        let pct = match last.as_ref() {
            Some((at, before)) => {
                let elapsed = now.saturating_duration_since(*at).as_secs_f32();
                if elapsed > 0.0 {
                    let delta: Duration = current
                        .iter()
                        .filter_map(|(key, cpu)| {
                            before.get(key).map(|prev| cpu.saturating_sub(*prev))
                        })
                        .sum();
                    let cores = std::thread::available_parallelism()
                        .map(|n| n.get() as f32)
                        .unwrap_or(1.0);
                    ((delta.as_secs_f32() / (elapsed * cores)) * 100.0).clamp(0.0, 100.0)
                } else {
                    0.0
                }
            }
            None => 0.0,
        };
        *last = Some((now, current));
        pct
    }

    pub fn sample() -> RuntimeStats {
        // SAFETY: GetCurrentProcess and GetCurrentProcessId require no preconditions and return process identifiers.
        let (self_handle, root_pid) = unsafe { (GetCurrentProcess(), GetCurrentProcessId()) };
        let mut cpu_samples = CpuSampleMap::new();
        let (host_created, uptime) = match process_times(self_handle) {
            Some((created, cpu, uptime)) => {
                cpu_samples.insert((root_pid, created), cpu);
                (Some(created), uptime)
            }
            None => (None, Duration::ZERO),
        };
        let (mut memory_bytes, mut virtual_bytes) = process_memory(self_handle);
        let (mut read_bytes, mut write_bytes) = process_io(self_handle);
        let (mut threads, descendants) = snapshot_tree(root_pid);

        for (pid, child_threads) in descendants {
            // SAFETY: OpenProcess returns null on access denial or exited process and an owned handle otherwise.
            let raw = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if raw.is_null() {
                continue;
            }
            let handle = OwnedHandle(raw);
            let Some((created, cpu, _)) = process_times(handle.0) else {
                continue;
            };
            if host_created.is_some_and(|root_created| created < root_created) {
                continue;
            }
            cpu_samples.insert((pid, created), cpu);
            threads = threads.saturating_add(child_threads);
            let (private, virt) = process_memory(handle.0);
            memory_bytes = memory_bytes.saturating_add(private);
            virtual_bytes = virtual_bytes.saturating_add(virt);
            let (rd, wr) = process_io(handle.0);
            read_bytes = read_bytes.saturating_add(rd);
            write_bytes = write_bytes.saturating_add(wr);
        }

        RuntimeStats {
            cpu_percent: cpu_percent(Instant::now(), cpu_samples),
            memory_bytes,
            virtual_bytes,
            threads,
            uptime_secs: uptime.as_secs(),
            read_bytes,
            write_bytes,
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::RuntimeStats;

    pub fn sample() -> RuntimeStats {
        RuntimeStats::default()
    }
}

#[tauri::command(async)]
pub fn runtime_stats() -> RuntimeStats {
    imp::sample()
}
