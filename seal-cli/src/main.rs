#[tokio::main]
async fn main() -> std::process::ExitCode {
    seal_cli::run().await
}
