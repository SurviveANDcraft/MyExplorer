#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod agent_setup;
mod anywhere;
mod backdrop;
mod archive;
mod commands;
mod dirsize;
mod disk;
mod error;
mod fs;
mod grep;
mod images;
mod imgedit;
mod index;
mod integration;
mod launch;
mod media;
mod music;
mod predict;
mod preview;
mod shellmenu;
mod shellops;
mod sta;
mod transfer;
mod types;
mod util;
mod vedit;
mod watch;
mod waveform;

use tauri::Manager;

fn main() {
    // Keep the WebView2 profile next to the rest of the app's data (one folder to manage).
    if std::env::var_os("WEBVIEW2_USER_DATA_FOLDER").is_none() {
        std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", util::data_dir().join("webview"));
    }
    let argv: Vec<String> = std::env::args().collect();
    // Headless search server for the `mx` CLI (no window, no single-instance handoff).
    if argv.iter().skip(1).any(|a| a == "--mx-daemon") {
        agent::run_daemon();
    }
    // Scripted agent setup (same as Settings → AI agents); the uninstaller uses --agents-uninstall.
    if let Some(code) = agent_setup::cli(&argv) {
        std::process::exit(code);
    }
    // Sign-in launch (Run entry) with Search from anywhere off: nothing to do.
    if !anywhere::pre_start(&argv) {
        std::process::exit(0);
    }
    // A later launch forwards itself to the running instance, which must be allowed to come to the front.
    // SAFETY: no preconditions.
    let _ = unsafe { windows::Win32::UI::WindowsAndMessaging::AllowSetForegroundWindow(windows::Win32::UI::WindowsAndMessaging::ASFW_ANY) };
    let cwd = std::env::current_dir().map(|d| d.to_string_lossy().into_owned()).unwrap_or_default();
    launch::set_initial(launch::parse(&argv, &cwd));
    let app = tauri::Builder::default()
        // Must be the first plugin: a second launch hands its args over and exits immediately.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| launch::on_second_instance(app, argv, cwd)))
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .register_asynchronous_uri_scheme_protocol("icon", |_ctx, req, responder| {
            let uri = req.uri().to_string();
            sta::SHELL.spawn(move || responder.respond(images::icon_response(&uri)));
        })
        .register_asynchronous_uri_scheme_protocol("thumb", |_ctx, req, responder| {
            let uri = req.uri().to_string();
            sta::THUMBS.spawn(move || responder.respond(images::thumb_response(&uri)));
        })
        .register_asynchronous_uri_scheme_protocol("pdf", |_ctx, req, responder| {
            let uri = req.uri().to_string();
            preview::pdf::POOL.spawn(move || responder.respond(preview::pdf::page_response(&uri)));
        })
        // A main page that starts loading (reload, park, navigation) owns no video any more.
        .on_page_load(|webview, payload| {
            if webview.label() == "main" && payload.event() == tauri::webview::PageLoadEvent::Started {
                media::release_all();
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::list_dir,
            commands::get_drives,
            commands::get_known_folders,
            commands::stat,
            commands::type_names,
            commands::list_subdirs,
            commands::dir_size,
            commands::cancel_dir_size,
            commands::read_text,
            commands::watch_dir,
            commands::unwatch_dir,
            commands::create_folder,
            commands::create_file,
            commands::rename,
            commands::delete,
            commands::transfer,
            commands::undo,
            commands::redo,
            commands::open,
            commands::open_with,
            commands::show_properties,
            commands::open_terminal,
            commands::clipboard_write_files,
            commands::clipboard_read_files,
            commands::clipboard_paste_data,
            commands::recent_changes,
            commands::search,
            commands::index_status,
            commands::record_visit,
            commands::get_frecent,
            commands::suggest_destinations,
            commands::suggest_next,
            commands::load_settings,
            commands::save_settings,
            commands::take_launch,
            commands::backdrop,
            commands::shell_menu_open,
            commands::shell_menu_invoke,
            commands::shell_menu_close,
            commands::drag_out,
            commands::compress,
            commands::extract,
            commands::cancel_archive,
            commands::grep,
            commands::cancel_grep,
            commands::integration_status,
            commands::set_integration,
            commands::hotkey_free,
            commands::agents_status,
            commands::set_agent,
            commands::agents_prompt,
            commands::prepare_update,
            commands::release_single_instance_lock,
            commands::open_notices,
            commands::invalidate_dir_sizes,
            commands::disk_tree,
            commands::disk_suggest,
            commands::disk_forget,
            commands::disk_release,
            commands::recycle_bin_info,
            commands::empty_recycle_bin,
            preview::pdf_info,
            preview::sheet_read,
            preview::video_open,
            preview::video_place,
            preview::video_control,
            preview::video_close,
            preview::video_info,
            preview::office_pdf,
            transfer::transfer_start,
            transfer::delete_start,
            transfer::transfer_resolve,
            transfer::transfer_control,
            transfer::transfer_reorder,
            transfer::transfer_retry,
            transfer::transfer_dismiss,
            transfer::transfer_list,
            transfer::transfer_conflicts,
            transfer::transfer_undo,
            anywhere::anywhere_status,
            anywhere::anywhere_apply,
            anywhere::anywhere_pause,
            anywhere::anywhere_hide,
            anywhere::anywhere_reveal,
            anywhere::main_boot,
            commands::image_save,
            commands::image_undo_replace,
            commands::image_pick,
            vedit::vedit_open,
            vedit::vedit_audio,
            vedit::vedit_fx,
            vedit::vedit_ovl,
            vedit::vedit_ovl_clip,
            vedit::vedit_ovl_activate,
            vedit::vedit_ovl_close,
            vedit::vedit_get,
            vedit::vedit_frame,
            vedit::vedit_place,
            vedit::vedit_control,
            vedit::vedit_set,
            vedit::vedit_ranges,
            vedit::vedit_goto,
            vedit::vedit_close,
            vedit::vedit_thumbs,
            vedit::vedit_thumbs_cancel,
            vedit::vedit_engine,
            vedit::vedit_keyframes,
            vedit::vedit_output_name,
            vedit::vedit_export,
            vedit::vedit_cancel,
            vedit::vedit_sample_size,
            vedit::vedit_pick,
            vedit::vedit_overlays,
            vedit::vedit_osd,
            vedit::vedit_cursor,
            vedit::vedit_clip,
            waveform::audio_peaks,
            waveform::audio_peaks_cancel,
            music::music_key,
            music::music_key_cached,
            music::music_key_cancel,
            music::music_shift,
            music::music_shift_cancel,
        ])
        .setup(|app| {
            let _ = util::APP.set(app.handle().clone());
            if let Some(w) = app.get_webview_window("main") {
                if let Ok(h) = w.hwnd() {
                    util::set_main_hwnd(h.0 as isize);
                }
                // Safety net: the UI shows the window after first paint; never stay invisible.
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(5));
                    if !w.is_visible().unwrap_or(true) && !anywhere::is_parked() {
                        let _ = w.show();
                    }
                });
            }
            index::warmup();
            index::start();
            agent::start_gui();
            preview::warmup();
            anywhere::init(app.handle());
            media::watch_main(app.handle());
            std::thread::spawn(|| {
                let _ = &*fs::HOME;
                predict::version();
                predict::frecency_snapshot();
            });
            Ok(())
        })
        .build(tauri::generate_context!());

    match app {
        Ok(app) => app.run(|_app, ev| {
            if let tauri::RunEvent::Exit = ev {
                media::release_all();
                predict::flush();
                index::shutdown();
            }
        }),
        Err(e) => {
            eprintln!("failed to start MyExplorer: {e}");
            std::process::exit(1);
        }
    }
}
