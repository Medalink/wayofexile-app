use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

mod ipc;

use wayofexile_core::discover::find_pob_runtime;
use wayofexile_core::model::{PobCalcOptions, SettingsPatch};
use wayofexile_core::{Error, Workspace, pob_calc, pob_worker};

const USAGE: &str = "usage:
  wayofexile version
  wayofexile scan --game <dir> [--docs <dir>] [--pob <dir>] [--build <id|name>] --out <dir>
  wayofexile status --out <dir>
  wayofexile import-build --out <dir> [--file <path>] [--name <name>] [--profile <name|index>]   (stdin or --file)
  wayofexile parse-item --out <dir>   (item text on stdin)
  wayofexile filter --out <dir> [--write] [--include-base]
  wayofexile export-vetting --out <dir>
  wayofexile pob-worker --runtime <dir> [--scratch <dir>]
  wayofexile pob-calc --xml <path> [--runtime <dir>] [--weapon-set <1|2|3>] [--skill-group <n>] [--boss <none|boss|pinnacle>] [--compare <item-txt-path>] [--json]
  wayofexile ipc --out <dir>   (JSON lines on stdin/stdout for the browser dev host)
  wayofexile ipc --list";

enum CliError {
    Usage(String),
    Runtime(String),
}

impl From<Error> for CliError {
    fn from(err: Error) -> Self {
        Self::Runtime(err.to_string())
    }
}

impl From<io::Error> for CliError {
    fn from(err: io::Error) -> Self {
        Self::Runtime(err.to_string())
    }
}

impl From<serde_json::Error> for CliError {
    fn from(err: serde_json::Error) -> Self {
        Self::Runtime(err.to_string())
    }
}

type CliResult = Result<(), CliError>;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match run(&args) {
        Ok(()) => ExitCode::SUCCESS,
        Err(CliError::Usage(message)) => {
            report(&format!("wayofexile: {message}\n{USAGE}"));
            ExitCode::from(2)
        }
        Err(CliError::Runtime(message)) => {
            report(&format!("wayofexile: {message}"));
            ExitCode::from(1)
        }
    }
}

fn report(message: &str) {
    let mut stderr = io::stderr();
    let _ = writeln!(stderr, "{message}");
}

fn emit(text: &str) -> CliResult {
    let mut stdout = io::stdout();
    writeln!(stdout, "{text}")?;
    Ok(())
}

fn emit_json(value: &serde_json::Value) -> CliResult {
    emit(&serde_json::to_string_pretty(value)?)
}

fn run(args: &[String]) -> CliResult {
    let Some((command, rest)) = args.split_first() else {
        return Err(CliError::Usage("missing command".to_owned()));
    };
    match command.as_str() {
        "version" => {
            parse_flags(rest, &[])?;
            emit(&format!("wayofexile {}", wayofexile_core::VERSION))
        }
        "scan" => scan(rest),
        "status" => status(rest),
        "import-build" => import_build(rest),
        "parse-item" => parse_item(rest),
        "filter" => filter_cmd(rest),
        "export-vetting" => export_vetting(rest),
        "pob-worker" => pob_worker_cmd(rest),
        "pob-calc" => pob_calc_cmd(rest),
        "ipc" => ipc::run(rest),
        other => Err(CliError::Usage(format!("unknown command {other}"))),
    }
}

fn parse_flags(args: &[String], allowed: &[&str]) -> Result<HashMap<String, String>, CliError> {
    let mut flags = HashMap::new();
    let mut iter = args.iter();
    while let Some(flag) = iter.next() {
        if !allowed.contains(&flag.as_str()) {
            return Err(CliError::Usage(format!("unexpected argument {flag}")));
        }
        let Some(value) = iter.next() else {
            return Err(CliError::Usage(format!("{flag} needs a value")));
        };
        flags.insert(flag.clone(), value.clone());
    }
    Ok(flags)
}

fn required(flags: &HashMap<String, String>, name: &str) -> Result<String, CliError> {
    flags
        .get(name)
        .cloned()
        .ok_or_else(|| CliError::Usage(format!("{name} is required")))
}

fn absolute(path: &str) -> PathBuf {
    std::path::absolute(path).unwrap_or_else(|_| Path::new(path).to_path_buf())
}

fn absolute_text(path: &str) -> String {
    absolute(path).to_string_lossy().into_owned()
}

fn open_workspace(flags: &HashMap<String, String>) -> Result<Workspace, CliError> {
    let out = required(flags, "--out")?;
    Ok(Workspace::open(absolute(&out))?)
}

fn scan(args: &[String]) -> CliResult {
    let flags = parse_flags(args, &["--game", "--docs", "--pob", "--build", "--out"])?;
    let game = required(&flags, "--game")?;
    let workspace = open_workspace(&flags)?;
    let patch = SettingsPatch {
        game_dir: Some(Some(absolute_text(&game))),
        docs_dir: flags.get("--docs").map(|dir| Some(absolute_text(dir))),
        pob_dir: flags.get("--pob").map(|dir| Some(absolute_text(dir))),
        ..SettingsPatch::default()
    };
    let settings = workspace.update_settings(patch)?;
    let ingest = workspace.ingest_now()?;
    let builds = workspace.refresh_builds()?;
    let selected = workspace.load_progress()?.selected_build_id;
    let pick = match flags.get("--build") {
        Some(wanted) => builds
            .iter()
            .find(|build| build.id == *wanted || build.name.eq_ignore_ascii_case(wanted)),
        None if selected.is_none() => builds.first(),
        None => None,
    };
    if let Some(build) = pick.filter(|build| selected.as_deref() != Some(build.id.as_str())) {
        workspace.select_build(&build.id)?;
    }
    emit_json(&serde_json::json!({
        "settings": settings,
        "ingest": ingest,
        "builds": builds,
        "selectedBuildId": workspace.load_progress()?.selected_build_id,
    }))
}

fn status(args: &[String]) -> CliResult {
    let flags = parse_flags(args, &["--out"])?;
    let workspace = open_workspace(&flags)?;
    workspace.ingest_now()?;
    emit_json(&serde_json::to_value(workspace.load_snapshot()?)?)
}

fn import_build(args: &[String]) -> CliResult {
    let flags = parse_flags(args, &["--out", "--file", "--name", "--profile"])?;
    let workspace = open_workspace(&flags)?;
    if let Some(file_path) = flags.get("--file") {
        let path = absolute(file_path);
        let bytes = std::fs::read(&path)?;
        let file_name = path
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("import.build");
        let (builds, build) = workspace.import_file_bytes(file_name, &bytes)?;
        return emit_json(&serde_json::json!({
            "build": build,
            "builds": builds,
            "selectedBuildId": workspace.load_progress()?.selected_build_id,
        }));
    }
    let mut raw = String::new();
    io::stdin().read_to_string(&mut raw)?;
    let build = workspace.import_inline(
        &raw,
        flags.get("--name").map(String::as_str),
        flags.get("--profile").map(String::as_str),
    )?;
    emit_json(&serde_json::json!({
        "build": build,
        "selectedBuildId": workspace.load_progress()?.selected_build_id,
    }))
}

fn parse_item(args: &[String]) -> CliResult {
    let flags = parse_flags(args, &["--out"])?;
    let workspace = open_workspace(&flags)?;
    let mut raw = String::new();
    io::stdin().read_to_string(&mut raw)?;
    match workspace.grade_item_text(&raw)? {
        Some(grade) => emit_json(&serde_json::to_value(grade)?),
        None => Err(CliError::Runtime(
            "stdin is not a gradeable Path of Exile 2 item".to_owned(),
        )),
    }
}

fn export_vetting(args: &[String]) -> CliResult {
    let flags = parse_flags(args, &["--out"])?;
    let workspace = open_workspace(&flags)?;
    let path = workspace.export_vetting_report()?;
    emit(&path.to_string_lossy())
}

fn filter_cmd(args: &[String]) -> CliResult {
    let mut write = false;
    let mut include_base = false;
    let mut value_args = Vec::new();
    for arg in args {
        match arg.as_str() {
            "--write" => write = true,
            "--include-base" => include_base = true,
            _ => value_args.push(arg.clone()),
        }
    }
    let flags = parse_flags(&value_args, &["--out"])?;
    let workspace = open_workspace(&flags)?;
    workspace.ingest_now()?;
    if write {
        let (path, report) = workspace.write_level_loot_filter(include_base)?;
        return emit_json(&serde_json::json!({
            "writtenPath": path.to_string_lossy(),
            "report": report,
        }));
    }
    emit_json(&serde_json::to_value(
        workspace.inspect_loot_filters(true)?,
    )?)
}

fn pob_worker_cmd(args: &[String]) -> CliResult {
    let flags = parse_flags(args, &["--runtime", "--scratch"])?;
    let runtime = match flags.get("--runtime") {
        Some(dir) => absolute(dir),
        None => find_pob_runtime(None).ok_or_else(|| {
            CliError::Runtime("no PoB2 runtime found; pass --runtime <dir>".to_owned())
        })?,
    };
    let scratch = flags.get("--scratch").map(|dir| absolute(dir));
    Ok(pob_worker::run_worker_stdio(&runtime, scratch.as_deref())?)
}

fn format_pob_num(value: f64) -> String {
    let abs = value.abs();
    if abs >= 1_000_000.0 {
        format!("{:.2}M", value / 1_000_000.0)
    } else if abs >= 10_000.0 {
        format!("{:.1}K", value / 1_000.0)
    } else if abs >= 1_000.0 {
        format!("{:.2}K", value / 1_000.0)
    } else {
        format!("{value:.0}")
    }
}

fn format_pob_calc_text(output: &pob_worker::PobCalcOutput) -> String {
    let calc = &output.calc;
    let mut lines = Vec::new();
    let main_dps = if calc.full_dps > 0.0 {
        calc.full_dps
    } else {
        calc.combined_dps
    };
    let timing = match output.compare_ms {
        Some(cmp_ms) => format!(
            "boot={}ms calc={}ms compare={}ms",
            output.boot_ms, output.calc_ms, cmp_ms
        ),
        None => format!("boot={}ms calc={}ms", output.boot_ms, output.calc_ms),
    };
    lines.push(format!(
        "PoB2 {} ({timing})  Weapon Set {}/{}",
        output.runtime_version, calc.weapon_set, calc.weapon_set_count
    ));
    if !calc.active_skill_name.is_empty() {
        lines.push(format!("Active skill: {}", calc.active_skill_name));
    }
    lines.push(format!(
        "{}: {}  |  EHP: {}  |  Life: {}  ES: {}  Mana: {}  Spirit: {}/{}",
        calc.dps_metric_label,
        format_pob_num(main_dps),
        format_pob_num(calc.ehp),
        format_pob_num(calc.life),
        format_pob_num(calc.energy_shield),
        format_pob_num(calc.mana),
        format_pob_num(calc.spirit_unreserved),
        format_pob_num(calc.spirit),
    ));
    lines.push(format!(
        "Resists: Fire {:.0}/{:.0}%  Cold {:.0}/{:.0}%  Lightning {:.0}/{:.0}%  Chaos {:.0}/{:.0}%",
        calc.fire_res,
        calc.fire_res_max,
        calc.cold_res,
        calc.cold_res_max,
        calc.lightning_res,
        calc.lightning_res_max,
        calc.chaos_res,
        calc.chaos_res_max,
    ));
    lines.push(String::new());
    lines.push("Skills DPS".to_owned());
    let enabled_skills: Vec<_> = calc.skills_dps.iter().filter(|s| s.enabled).collect();
    if enabled_skills.is_empty() {
        lines.push("  (no enabled skills)".to_owned());
    } else {
        for skill in enabled_skills {
            let active_mark = if skill.active { "*" } else { " " };
            let name = if skill.name.is_empty() {
                &skill.label
            } else {
                &skill.name
            };
            if !skill.calculated {
                lines.push(format!("  {active_mark} {name:<28} (unavailable)"));
            } else {
                lines.push(format!(
                    "  {active_mark} {name:<28} {:>10}  {:>5.1}%  {:.2}/s",
                    format_pob_num(skill.combined_dps),
                    skill.dps_share_pct,
                    skill.speed,
                ));
            }
        }
    }
    let total_label = if calc.total_gem_dps_incomplete {
        "Total across gems (partial)"
    } else {
        "Total across gems"
    };
    lines.push(format!(
        "  {total_label}: {}",
        format_pob_num(calc.total_gem_dps)
    ));
    if let Some(ref impact) = output.compare {
        lines.push(String::new());
        lines.push(format!(
            "Compare ({}): {:?}  {:+.1}% {}  {:+.1}% EHP",
            impact.slot,
            impact.verdict,
            impact.dps_delta_pct,
            impact.dps_metric_label,
            impact.ehp_delta_pct,
        ));
        for tip in &impact.tips {
            lines.push(format!("  - {tip}"));
        }
    }
    lines.join("\n")
}

fn pob_calc_cmd(args: &[String]) -> CliResult {
    let mut json_out = false;
    let mut value_args = Vec::new();
    for arg in args {
        if arg == "--json" {
            json_out = true;
        } else {
            value_args.push(arg.clone());
        }
    }
    let flags = parse_flags(
        &value_args,
        &[
            "--xml",
            "--runtime",
            "--weapon-set",
            "--skill-group",
            "--boss",
            "--compare",
        ],
    )?;
    let xml_path = absolute(&required(&flags, "--xml")?);
    let runtime = match flags.get("--runtime") {
        Some(dir) => absolute(dir),
        None => find_pob_runtime(None).ok_or_else(|| {
            CliError::Runtime("no PoB2 runtime found; pass --runtime <dir>".to_owned())
        })?,
    };
    let raw_build = std::fs::read_to_string(&xml_path)?;
    let xml = pob_calc::decode_build_input(&raw_build)?;
    let weapon_set = match flags.get("--weapon-set") {
        Some(raw) => {
            let parsed: u8 = raw
                .parse()
                .map_err(|_| CliError::Usage("--weapon-set must be 1, 2, or 3".to_owned()))?;
            if !(1..=3).contains(&parsed) {
                return Err(CliError::Usage(
                    "--weapon-set must be 1, 2, or 3".to_owned(),
                ));
            }
            Some(parsed)
        }
        None => None,
    };
    let skill_group = match flags.get("--skill-group") {
        Some(raw) => Some(
            raw.parse::<usize>()
                .ok()
                .filter(|val| *val >= 1)
                .ok_or_else(|| {
                    CliError::Usage("--skill-group must be a positive integer".to_owned())
                })?,
        ),
        None => None,
    };
    let boss_mode = match flags.get("--boss") {
        Some(raw) => match raw.trim().to_ascii_lowercase().as_str() {
            "none" | "" => "None".to_owned(),
            "boss" => "Boss".to_owned(),
            "pinnacle" => "Pinnacle".to_owned(),
            "uber" => "Uber".to_owned(),
            _ => {
                return Err(CliError::Usage(
                    "--boss must be none, boss, pinnacle, or uber".to_owned(),
                ));
            }
        },
        None => String::new(),
    };
    let compare_text = match flags.get("--compare") {
        Some(path) => Some(std::fs::read_to_string(absolute(path))?),
        None => None,
    };
    let options = PobCalcOptions {
        skill_group,
        weapon_set,
        boss_mode,
    };
    let source = xml_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("cli");
    let output = pob_worker::calc_once(&runtime, &xml, source, &options, compare_text.as_deref())?;
    if json_out {
        emit_json(&serde_json::json!({
            "runtimeVersion": output.runtime_version,
            "bootMs": output.boot_ms,
            "calcMs": output.calc_ms,
            "compareMs": output.compare_ms,
            "calc": output.calc,
            "compare": output.compare,
        }))
    } else {
        emit(&format_pob_calc_text(&output))
    }
}
