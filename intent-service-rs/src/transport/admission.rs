//! What a submission is, and how admitting or executing one fails, as clients see it.

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::{
    error::Error,
    fmt::{Display, Formatter, Result as FmtResult},
};

/// A sealed submission and the quote it accepts: the body of `/relay/submit`.
pub use crate::domain::relay::Enqueue;
#[derive(Debug, PartialEq, Eq)]
pub enum AdmissionError {
    Invalid,
    DepositListed,
    Conflict,
    InputsReserved,
    Unavailable,
    RpcUnavailable,
    DeploymentUnavailable,
    SimulationFailed(&'static str),
    StorageUnavailable,
    Capacity,
}
impl Display for AdmissionError {
    fn fmt(&self, f: &mut Formatter<'_>) -> FmtResult {
        f.write_str(match self {
            Self::DepositListed => "deposit_address_listed",
            Self::Invalid => "invalid_intent",
            Self::Conflict => "submission_conflict",
            Self::InputsReserved => "inputs_reserved",
            Self::Unavailable => "admission_unavailable",
            Self::RpcUnavailable => "rpc_unavailable",
            Self::DeploymentUnavailable => "deployment_unavailable",
            Self::SimulationFailed(_) => "simulation_failed",
            Self::StorageUnavailable => "recovery_storage_unavailable",
            Self::Capacity => "service_at_capacity",
        })
    }
}
impl Error for AdmissionError {}
impl AdmissionError {
    pub fn from_execution(error: anyhow::Error) -> Self {
        // Never expose raw provider, database or journal errors to clients.
        error.downcast::<Self>().unwrap_or(Self::Unavailable)
    }
}
impl IntoResponse for AdmissionError {
    fn into_response(self) -> Response {
        super::metrics::METRICS.admission(match self {
            Self::DepositListed => "deposit_address_listed",
            Self::Invalid => "invalid_intent",
            Self::Conflict => "submission_conflict",
            Self::InputsReserved => "inputs_reserved",
            Self::Unavailable => "admission_unavailable",
            Self::RpcUnavailable => "rpc_unavailable",
            Self::DeploymentUnavailable => "deployment_unavailable",
            Self::SimulationFailed(_) => "simulation_failed",
            Self::StorageUnavailable => "recovery_storage_unavailable",
            Self::Capacity => "service_at_capacity",
        });
        let reason = if let Self::SimulationFailed(reason) = self {
            Some(reason)
        } else {
            None
        };
        let (status, code) = match self {
            Self::DepositListed => (StatusCode::FORBIDDEN, "deposit_address_listed"),
            Self::Invalid => (StatusCode::UNPROCESSABLE_ENTITY, "invalid_intent"),
            Self::Conflict => (StatusCode::CONFLICT, "submission_conflict"),
            Self::InputsReserved => (StatusCode::CONFLICT, "inputs_reserved"),
            Self::Unavailable => (StatusCode::SERVICE_UNAVAILABLE, "admission_unavailable"),
            Self::RpcUnavailable => (StatusCode::SERVICE_UNAVAILABLE, "rpc_unavailable"),
            Self::DeploymentUnavailable => {
                (StatusCode::SERVICE_UNAVAILABLE, "deployment_unavailable")
            }
            Self::SimulationFailed(_) => (StatusCode::UNPROCESSABLE_ENTITY, "simulation_failed"),
            Self::StorageUnavailable => (
                StatusCode::SERVICE_UNAVAILABLE,
                "recovery_storage_unavailable",
            ),
            Self::Capacity => (StatusCode::SERVICE_UNAVAILABLE, "service_at_capacity"),
        };
        let mut body = json!({"error":code});
        if let Some(reason) = reason {
            body["reason"] = reason.into();
        }
        let mut response = (status, Json(body)).into_response();
        if status == StatusCode::SERVICE_UNAVAILABLE {
            response
                .headers_mut()
                .insert("retry-after", "15".parse().unwrap());
        }
        response
    }
}
