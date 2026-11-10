#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    screencopy_remote_agent_lib::run()
}
