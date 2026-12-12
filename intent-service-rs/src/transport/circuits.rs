//! Tor circuits as client identities for the onion service.
//!
//! Tor gives an onion service no client address, so by default every onion request shares one
//! budget. With `HiddenServiceExportCircuitID haproxy`, tor opens each connection to the service
//! with a PROXY protocol v1 line whose source address carries the circuit's global identifier
//! (`fc00:dead:beef:4dad::/64`). This listener reads that line and reports the address as the
//! connection's peer, so the API's limits apply to each circuit, inside the shared onion budget
//! that still bounds them all.
//!
//! A connection without the line is passed on untouched, with its real peer: the operator can
//! still open the local site. Such a connection, and any whose address carries no circuit, shares
//! the onion identity as before.

use std::{
    io,
    net::{IpAddr, SocketAddr},
    time::Duration,
};

use tokio::{
    io::AsyncReadExt,
    net::{TcpListener, TcpStream},
    sync::mpsc,
    task::JoinHandle,
    time::{self, Instant},
};

/// The longest PROXY v1 line, its CRLF included.
const MAX_LINE: usize = 107;
/// How long tor has to send the line once it connects.
const LINE_WAIT: Duration = Duration::from_secs(5);
/// Connections whose line has been read, waiting for the server to take them.
const QUEUE: usize = 128;

/// What a PROXY v1 line says: the client's address, `None` for `UNKNOWN`. `Err` for anything else.
pub fn parse(line: &[u8]) -> Result<Option<SocketAddr>, ()> {
    let line = std::str::from_utf8(line).map_err(|_| ())?;
    let fields: Vec<&str> = line.split(' ').collect();
    match fields.as_slice() {
        ["PROXY", "UNKNOWN", ..] => Ok(None),
        [
            "PROXY",
            family @ ("TCP4" | "TCP6"),
            source,
            destination,
            source_port,
            destination_port,
        ] => {
            let source: IpAddr = source.parse().map_err(|_| ())?;
            let destination: IpAddr = destination.parse().map_err(|_| ())?;
            let port = |text: &str| {
                (!text.is_empty() && text.len() <= 5 && text.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| text.parse::<u16>().ok())
                    .flatten()
            };
            let (Some(source_port), Some(_)) = (port(source_port), port(destination_port)) else {
                return Err(());
            };
            let v6 = *family == "TCP6";
            if source.is_ipv6() != v6 || destination.is_ipv6() != v6 {
                return Err(());
            }
            Ok(Some(SocketAddr::new(source, source_port)))
        }
        _ => Err(()),
    }
}

/// The peer to report for a fresh connection: the PROXY line's source when one comes first,
/// else the real peer. `None` drops the connection: a malformed or unfinished line.
async fn proxied(stream: &mut TcpStream, peer: SocketAddr) -> io::Result<Option<SocketAddr>> {
    let deadline = Instant::now() + LINE_WAIT;
    let mut seen = [0u8; MAX_LINE];
    loop {
        let n = stream.peek(&mut seen).await?;
        if n == 0 {
            return Ok(Some(peer));
        }
        let start = &seen[..n.min(6)];
        if !b"PROXY ".starts_with(start) {
            return Ok(Some(peer));
        }
        if let Some(end) = seen[..n].windows(2).position(|pair| pair == b"\r\n") {
            let mut line = vec![0; end + 2];
            stream.read_exact(&mut line).await?;
            return Ok(parse(&line[..end])
                .ok()
                .map(|source| source.unwrap_or(peer)));
        }
        if n == MAX_LINE || Instant::now() >= deadline {
            return Ok(None);
        }
        // Tor sends the line in one write; a partial one finishes within moments.
        time::sleep(Duration::from_millis(5)).await;
    }
}

/// A listener that reports each connection's Tor circuit as its peer address.
pub struct CircuitListener {
    incoming: mpsc::Receiver<(TcpStream, SocketAddr)>,
    local: SocketAddr,
    task: JoinHandle<()>,
}

impl CircuitListener {
    pub fn new(listener: TcpListener) -> io::Result<Self> {
        let local = listener.local_addr()?;
        let (sender, incoming) = mpsc::channel(QUEUE);
        // Lines are read in tasks of their own, so a connection that sends nothing never holds
        // up the next one.
        let task = tokio::spawn(async move {
            loop {
                let Ok((mut stream, peer)) = listener.accept().await else {
                    time::sleep(Duration::from_millis(50)).await;
                    continue;
                };
                let sender = sender.clone();
                tokio::spawn(async move {
                    if let Ok(Ok(Some(peer))) =
                        time::timeout(LINE_WAIT, proxied(&mut stream, peer)).await
                    {
                        let _ = sender.send((stream, peer)).await;
                    }
                });
            }
        });
        Ok(Self {
            incoming,
            local,
            task,
        })
    }
}

impl Drop for CircuitListener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl axum::serve::Listener for CircuitListener {
    type Io = TcpStream;
    type Addr = SocketAddr;

    async fn accept(&mut self) -> (Self::Io, Self::Addr) {
        match self.incoming.recv().await {
            Some(connection) => connection,
            // The accepting task only ends when the listener is dropped.
            None => std::future::pending().await,
        }
    }

    fn local_addr(&self) -> io::Result<Self::Addr> {
        Ok(self.local)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::serve::Listener;
    use tokio::io::AsyncWriteExt;

    #[test]
    fn reads_the_address_tor_gives_a_circuit_and_refuses_anything_else() {
        let circuit = parse(b"PROXY TCP6 fc00:dead:beef:4dad::12:3456 ::1 65535 80")
            .unwrap()
            .unwrap();
        assert_eq!(circuit.ip().to_string(), "fc00:dead:beef:4dad::12:3456");
        assert_eq!(
            crate::transport::api::tor_circuit(circuit),
            Some(0x0012_3456)
        );
        let ordinary = parse(b"PROXY TCP4 192.0.2.1 192.0.2.2 1234 80")
            .unwrap()
            .unwrap();
        assert_eq!(ordinary, "192.0.2.1:1234".parse().unwrap());
        assert_eq!(crate::transport::api::tor_circuit(ordinary), None);
        assert_eq!(parse(b"PROXY UNKNOWN"), Ok(None));
        for line in [
            &b"PROXY TCP6 fc00:dead:beef:4dad::1 ::1 1"[..],
            b"PROXY TCP4 fc00::1 ::1 1 80",
            b"PROXY TCP6 192.0.2.1 ::1 1 80",
            b"PROXY TCP6 ::1 ::1 65536 80",
            b"PROXY TCP6 ::1 ::1 +1 80",
            b"PROXY  TCP6 ::1 ::1 1 80",
            b"GET / HTTP/1.1",
            b"PROXY TCP6 ::1 ::1 1 80 extra",
        ] {
            assert!(parse(line).is_err(), "{}", String::from_utf8_lossy(line));
        }
        // Only the circuit prefix with its two zero groups names a circuit.
        assert_eq!(
            crate::transport::api::tor_circuit("[fc00:dead:beef:4dad:1::2]:1".parse().unwrap()),
            None
        );
    }

    async fn connect(listener: &CircuitListener, bytes: &[u8]) -> TcpStream {
        let mut client = TcpStream::connect(listener.local).await.unwrap();
        client.write_all(bytes).await.unwrap();
        client
    }

    #[tokio::test]
    async fn a_proxied_connection_reports_its_circuit_and_keeps_the_request_bytes() {
        let mut listener =
            CircuitListener::new(TcpListener::bind("127.0.0.1:0").await.unwrap()).unwrap();
        let _client = connect(
            &listener,
            b"PROXY TCP6 fc00:dead:beef:4dad::1:2 ::1 7 80\r\nGET / HTTP/1.1\r\n\r\n",
        )
        .await;
        let (mut stream, peer) = listener.accept().await;
        assert_eq!(crate::transport::api::tor_circuit(peer), Some(0x0001_0002));
        let mut rest = [0u8; 18];
        stream.read_exact(&mut rest).await.unwrap();
        assert_eq!(&rest, b"GET / HTTP/1.1\r\n\r\n");

        // A plain client keeps its own address and every byte it sent.
        let client = connect(&listener, b"GET /app HTTP/1.1\r\n\r\n").await;
        let (mut stream, peer) = listener.accept().await;
        assert_eq!(peer, client.local_addr().unwrap());
        let mut rest = [0u8; 21];
        stream.read_exact(&mut rest).await.unwrap();
        assert_eq!(&rest, b"GET /app HTTP/1.1\r\n\r\n");

        // A malformed line is dropped; a silent connection does not hold up the next one.
        let _bad = connect(&listener, b"PROXY TCP6 nonsense\r\n").await;
        let _silent = connect(&listener, b"").await;
        let _good = connect(
            &listener,
            b"PROXY TCP6 fc00:dead:beef:4dad::0:9 ::1 7 80\r\nGET / HTTP/1.1\r\n\r\n",
        )
        .await;
        let (_, peer) = time::timeout(Duration::from_secs(2), listener.accept())
            .await
            .unwrap();
        assert_eq!(crate::transport::api::tor_circuit(peer), Some(9));
    }
}
