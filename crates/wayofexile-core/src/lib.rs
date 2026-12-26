pub mod advice;
pub mod builds;
pub mod discover;
pub mod error;
pub mod filter;
pub mod game_data;
pub mod grader;
mod history;
pub mod import;
pub mod model;
pub mod page_link;
pub mod parser;
pub mod pob_calc;
pub mod pob_worker;
pub mod reducer;
pub mod session_owner;
mod snapshot_changes;
pub mod store;
pub mod tail;
pub mod upload;
mod workspace;

pub use error::{Error, Result};
pub use game_data::GameData;
pub use workspace::{FieldUpdate, Workspace, client_log_path};

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
