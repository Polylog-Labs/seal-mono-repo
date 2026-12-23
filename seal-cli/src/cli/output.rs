//! One machine envelope, including setup and argument errors. A caller can
//! branch on a code and a next action without interpreting shell text.
use std::{fmt, process::ExitCode};

use anyhow::Result;
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct Problem {
    pub code: &'static str,
    message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation_id: Option<String>,
    pub next: Vec<Value>,
    #[serde(skip)]
    usage: bool,
}

impl Problem {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            field: None,
            retryable: false,
            max: None,
            operation_id: None,
            next: vec![],
            usage: false,
        }
    }

    pub fn field(mut self, field: impl Into<String>) -> Self {
        self.field = Some(field.into());
        self
    }

    pub fn usage(mut self) -> Self {
        self.usage = true;
        self
    }

    pub fn next(mut self, action: Value) -> Self {
        self.next.push(action);
        self
    }

    pub fn setup() -> Self {
        Self::new("profile_required",
            "Choose --profile NAME for a sandbox or --config FILE for a live deployment. Start offline with `seal sandbox init demo`.")
            .next(json!({"action":"sandbox.init","name":"demo"}))
            .next(json!({"action":"doctor"}))
    }

    pub fn sandbox_required() -> Self {
        Self::new("profile_required", "This action needs a sandbox. Use --profile NAME or create one with `seal sandbox init demo`.")
            .field("profile").next(json!({"action":"sandbox.init","name":"demo"}))
    }
}

impl fmt::Display for Problem {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for Problem {}

pub(super) fn finish(machine: bool, result: Result<Value>) -> ExitCode {
    match result {
        Ok(data) => {
            if machine {
                println!("{}", json!({"schemaVersion":1,"ok":true,"data":data}));
            } else {
                super::human::print(&data);
            }
            ExitCode::SUCCESS
        }
        Err(error) => {
            let fallback;
            let problem = match error.downcast_ref::<Problem>() {
                Some(problem) => problem,
                None => {
                    fallback = Problem::new("command_failed", format!("{error:#}"));
                    &fallback
                }
            };
            if machine {
                println!("{}", json!({"schemaVersion":1,"ok":false,"error":problem}));
            } else {
                eprintln!("seal: {problem}");
            }
            if problem.usage {
                ExitCode::from(2)
            } else {
                ExitCode::FAILURE
            }
        }
    }
}
