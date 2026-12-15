//! Native-messaging host launched by Chrome. stdout carries ONLY protocol
//! frames, so all logging goes to stderr (Chrome writes it to its own log).

use std::io::{self, BufReader, BufWriter};

use sovereign_lib::native_host::{read_frame, write_frame, Host};

fn main() {
    tracing_subscriber::fmt()
        .with_writer(io::stderr)
        .with_ansi(false)
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("SOVEREIGN_HOST_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("warn")),
        )
        .init();

    if let Err(e) = run() {
        tracing::error!(error = %e, "host exiting");
        std::process::exit(1);
    }
}

fn run() -> anyhow::Result<()> {
    let db_path = match std::env::var_os("SOVEREIGN_DB") {
        Some(p) => p.into(),
        None => sovereign_lib::db::default_db_path()
            .ok_or_else(|| anyhow::anyhow!("cannot resolve data directory"))?,
    };
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let mut host = Host::new(db_path);

    let mut stdin = BufReader::new(io::stdin().lock());
    let mut stdout = BufWriter::new(io::stdout().lock());
    // Requests are handled one at a time; each is a few ms of SQLite work.
    while let Some(req) = read_frame(&mut stdin)? {
        let resp = rt.block_on(host.handle(&req));
        write_frame(&mut stdout, &resp)?;
    }
    Ok(())
}
