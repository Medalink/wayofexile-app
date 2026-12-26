#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod advisor;
mod advisor_prices;
mod build_import;
mod clipboard;
mod commands;
mod death_card;
#[cfg(debug_assertions)]
mod disk_ui;
mod home;
mod hotkey;
mod overlay;
mod page;
mod platform;
mod pob_engine;
mod runtime;
mod social;
mod state;
mod tls;
mod updater;
mod upload;
mod watch;
mod window_state;
#[cfg(windows)]
mod xp_bar;
mod xp_reader;

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use wayofexile_core::Workspace;
use wayofexile_core::model::SettingsPatch;

const MAIN_LABEL: &str = "main";

fn best_effort<T, E>(outcome: Result<T, E>) {
    drop(outcome);
}

fn discover_first_run(workspace: &Workspace) {
    if home::is_isolated() {
        return;
    }
    let Ok(settings) = workspace.load_settings() else {
        return;
    };
    if settings.game_dir.is_some() && settings.pob_runtime_dir.is_some() {
        return;
    }
    let found = workspace.discover_paths();
    let path_text = |path: std::path::PathBuf| Some(path.to_string_lossy().into_owned());
    let patch = if settings.game_dir.is_none() {
        SettingsPatch {
            game_dir: found.game_dir.map(path_text),
            docs_dir: found.docs_dir.map(path_text),
            pob_dir: found.pob_dir.map(path_text),
            pob_runtime_dir: settings
                .pob_runtime_dir
                .is_none()
                .then_some(found.pob_runtime_dir)
                .flatten()
                .map(path_text),
            ..SettingsPatch::default()
        }
    } else {
        SettingsPatch {
            pob_runtime_dir: found.pob_runtime_dir.map(path_text),
            ..SettingsPatch::default()
        }
    };
    best_effort(workspace.update_settings(patch));
}

fn open_main_window(app: &AppHandle) -> tauri::Result<()> {
    let mut builder =
        WebviewWindowBuilder::new(app, MAIN_LABEL, WebviewUrl::App("index.html".into()))
            .title("Way of Exile")
            .decorations(false)
            .shadow(true)
            .visible(false)
            .background_color(tauri::window::Color(0x0c, 0x0c, 0x10, 255))
            .inner_size(1420.0, 860.0)
            .min_inner_size(960.0, 620.0)
            .resizable(true);
    if let Some(data) = home::webview_data() {
        builder = builder.data_directory(data);
    }
    let window = builder.build()?;
    window_state::restore(&window);
    let _ = window.show();
    Ok(())
}

fn on_window_event(window: &tauri::Window, event: &WindowEvent) {
    if window.label() != MAIN_LABEL {
        return;
    }
    match event {
        WindowEvent::Focused(focused) => advisor::window_focus(window.app_handle(), *focused),
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => window_state::record(window, false),
        WindowEvent::CloseRequested { .. } => {
            pob_engine::begin_shutdown(window.app_handle());
            window_state::record(window, true);
        }
        WindowEvent::Destroyed => {
            window_state::flush_now();
            hotkey::stop();
            pob_engine::shutdown(window.app_handle());
            overlay::close(window.app_handle());
            window.app_handle().exit(0);
        }
        _ => {}
    }
}

fn main() {
    if let Some((runtime_dir, scratch_dir)) = pob_engine::worker_mode_arg() {
        pob_engine::run_worker_process(&runtime_dir, scratch_dir.as_deref());
        return;
    }
    home::from_args();
    home::redirect_temp();

    let workspace = match Workspace::open_default() {
        Ok(workspace) => workspace,
        Err(err) => {
            platform::report_fatal(&format!(
                "Way of Exile could not open its data folder: {err}"
            ));
            return;
        }
    };
    if !platform::claim_instance(workspace.paths().settings_dir()) {
        platform::focus_existing();
        return;
    }
    discover_first_run(&workspace);
    best_effort(workspace.seed_snapshot_history());

    #[cfg(debug_assertions)]
    let context = tauri::generate_context!(assets = disk_ui::DiskUi::new());
    #[cfg(not(debug_assertions))]
    let context = tauri::generate_context!();
    let mut builder = tauri::Builder::default();
    if fleet_updater::is_active(context.config()) {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }
    let built = builder
        .manage(workspace)
        .manage(pob_engine::PobEngine::new())
        .manage(advisor::Advisor::default())
        .invoke_handler(tauri::generate_handler![
            commands::get_game_data,
            commands::app_state,
            commands::discover_paths,
            commands::set_settings,
            commands::ingest_now,
            commands::select_build,
            commands::import_build,
            commands::import_build_file,
            commands::delete_imported_build,
            commands::set_build_vendor_regex,
            commands::set_build_loot_filter,
            commands::copy_text,
            commands::tick_step,
            commands::tick_all_due,
            commands::toggle_campaign_bonus,
            commands::dismiss_death_card,
            commands::tag_death,
            commands::set_atlas,
            commands::set_experience,
            commands::set_manual_level,
            commands::set_pinned_character,
            commands::select_character,
            commands::clear_active_character,
            commands::remove_character,
            commands::reset_progress,
            commands::grade_item_text,
            commands::grade_clipboard,
            commands::set_overlay_config,
            commands::set_overlay_visible,
            commands::set_overlay_edit_mode,
            commands::set_overlay_cursor_capture,
            commands::export_vetting_report,
            commands::read_local_art,
            commands::update_info,
            commands::update_check,
            commands::update_set_track,
            commands::update_install,
            commands::upload_status,
            commands::upload_check,
            commands::upload_sync_now,
            commands::upload_link_code,
            commands::upload_unlink,
            commands::upload_delete_all,
            commands::upload_list_characters,
            commands::upload_delete_character,
            commands::upload_keep_character,
            commands::toggle_passive_node,
            commands::clear_manual_passives,
            commands::link_poeninja_character,
            commands::refresh_poeninja_character,
            commands::unlink_poeninja_character,
            commands::set_page_link,
            commands::snapshot_history,
            commands::snapshot_history_changes,
            commands::open_history_page,
            commands::open_character_page,
            commands::open_friend_page,
            commands::accept_snapshot_offer,
            commands::inspect_loot_filters,
            commands::write_level_loot_filter,
            advisor::pob_advice,
            commands::pob_status,
            commands::pob_calc,
            commands::pob_compare_item,
            commands::install_pob_runtime,
            commands::upsert_friend,
            commands::remove_friend,
            commands::refresh_friend,
            commands::import_friend_source,
            commands::sync_guilds,
            commands::create_guild,
            commands::join_guild,
            commands::rotate_guild_invite,
            commands::leave_guild,
            commands::remove_guild_member,
            commands::add_local_guild_member,
            commands::fetch_guild_roster,
            runtime::runtime_stats,
        ])
        .on_window_event(on_window_event)
        .setup(|app| {
            advisor::start(app.handle());
            open_main_window(app.handle())?;
            let workspace = app.state::<Workspace>();
            let mut overlay_config = workspace.load_overlay().unwrap_or_default();
            if overlay_config.edit_mode {
                overlay_config.edit_mode = false;
                best_effort(workspace.set_overlay_edit_mode(false));
            }
            let hotkeys = overlay_config.hotkeys.clone();
            best_effort(state::apply_overlay_now(app.handle(), overlay_config));
            let _ = hotkey::sync(app.handle(), &hotkeys);
            watch::start(app.handle().clone());
            clipboard::start(app.handle().clone());
            updater::spawn(app.handle().clone());
            pob_engine::calculate_missing_history_at_start(app.handle());
            Ok(())
        })
        .build(context);
    match built {
        Ok(app) => app.run(|_, _| {}),
        Err(err) => platform::report_fatal(&format!(
            "Way of Exile failed to start: {err}\n\nIf the Microsoft Edge WebView2 Runtime is not installed, install it and start Way of Exile again."
        )),
    }
}
