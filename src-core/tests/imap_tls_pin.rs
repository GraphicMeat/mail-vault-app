//! Loopback certificate pinning through the IMAP TLS seam (`imap::tls::connect`),
//! against real TLS handshakes with self-signed certs. Runs on whichever client
//! backend the build selects: native-tls by default, rustls with `tls-rustls`.

use std::sync::Arc;

use async_std::io::{ReadExt, WriteExt};
use async_std::net::{TcpListener, TcpStream};
use futures_rustls::rustls::pki_types::{CertificateDer, PrivatePkcs8KeyDer};
use futures_rustls::rustls::ServerConfig;
use futures_rustls::TlsAcceptor;
use mailvault_core::imap::tls::{self, LoopbackPin};
use mailvault_core::tls_pin::{fingerprint, PinStore};

struct SelfSigned {
    der: Vec<u8>,
    acceptor: TlsAcceptor,
}

fn self_signed() -> SelfSigned {
    let rcgen::CertifiedKey { cert, signing_key } =
        rcgen::generate_simple_self_signed(vec!["localhost".to_string(), "127.0.0.1".to_string()]).unwrap();
    let der = cert.der().to_vec();
    let key = PrivatePkcs8KeyDer::from(signing_key.serialize_der());
    let config = ServerConfig::builder_with_provider(Arc::new(futures_rustls::rustls::crypto::ring::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![CertificateDer::from(der.clone())], key.into())
        .unwrap();
    SelfSigned { der, acceptor: TlsAcceptor::from(Arc::new(config)) }
}

/// One TLS echo of one byte with `cert`'s acceptor; returns the server's port.
async fn serve_once(acceptor: TlsAcceptor) -> u16 {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    async_std::task::spawn(async move {
        if let Ok((tcp, _)) = listener.accept().await {
            if let Ok(mut tls) = acceptor.accept(tcp).await {
                let mut b = [0u8; 1];
                if tls.read_exact(&mut b).await.is_ok() {
                    let _ = tls.write_all(&b).await;
                    let _ = tls.flush().await;
                }
            }
        }
    });
    port
}

/// Connect to a fresh server presenting `cert`, pinned under `endpoint` in
/// `store`, and echo a byte when the connect is accepted.
async fn connect_pinned(cert: &SelfSigned, store: &PinStore, endpoint: &str) -> Result<(), String> {
    let port = serve_once(cert.acceptor.clone()).await;
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let pin = LoopbackPin { store, endpoint: endpoint.to_string() };
    let mut tls = tls::connect("127.0.0.1", tcp, Some(pin)).await.map_err(|e| e.to_string())?;
    tls.write_all(b"x").await.unwrap();
    tls.flush().await.unwrap();
    let mut b = [0u8; 1];
    tls.read_exact(&mut b).await.unwrap();
    assert_eq!(&b, b"x");
    Ok(())
}

// The endpoint is fixed, not the ephemeral port: a restarted bridge keeps its
// port, and each test owns its store.
const ENDPOINT: &str = "127.0.0.1:1143";

#[async_std::test]
async fn first_connect_pins_the_leaf_and_the_same_cert_is_accepted_again() {
    let store = PinStore::in_memory();
    let a = self_signed();
    connect_pinned(&a, &store, ENDPOINT).await.expect("first use is accepted");
    assert_eq!(store.pinned(ENDPOINT), Some(fingerprint(&a.der)), "the presented leaf is pinned");
    connect_pinned(&a, &store, ENDPOINT).await.expect("the pinned cert is accepted");
}

#[async_std::test]
async fn a_different_cert_is_rejected_once_pinned() {
    let store = PinStore::in_memory();
    let (a, b) = (self_signed(), self_signed());
    connect_pinned(&a, &store, ENDPOINT).await.unwrap();
    let err = connect_pinned(&b, &store, ENDPOINT).await.expect_err("another self-signed cert is rejected");
    assert!(err.contains("does not match the one pinned"), "{err}");
    assert_eq!(
        mailvault_core::net::classify_connection_error(&err).code(),
        "tls",
        "the UI shows its certificate message: {err}"
    );
    assert_eq!(store.pinned(ENDPOINT), Some(fingerprint(&a.der)), "the pin is unchanged");
}

#[async_std::test]
async fn forgetting_the_pin_accepts_the_new_cert_and_pins_it() {
    let store = PinStore::in_memory();
    let (a, b) = (self_signed(), self_signed());
    connect_pinned(&a, &store, ENDPOINT).await.unwrap();
    store.forget(ENDPOINT);
    connect_pinned(&b, &store, ENDPOINT).await.expect("a cleared pin re-allows a new cert");
    assert_eq!(store.pinned(ENDPOINT), Some(fingerprint(&b.der)));
    connect_pinned(&a, &store, ENDPOINT).await.expect_err("and the old cert is now the stranger");
}

#[async_std::test]
async fn pins_persist_across_a_restart() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(mailvault_core::tls_pin::FILE_NAME);
    let (a, b) = (self_signed(), self_signed());
    connect_pinned(&a, &PinStore::at(path.clone()), ENDPOINT).await.unwrap();
    let reopened = PinStore::at(path);
    connect_pinned(&b, &reopened, ENDPOINT).await.expect_err("a new process still holds the pin");
    connect_pinned(&a, &reopened, ENDPOINT).await.expect("and accepts the pinned cert");
}

#[async_std::test]
async fn without_a_pin_a_self_signed_cert_fails_full_validation() {
    let a = self_signed();
    let port = serve_once(a.acceptor.clone()).await;
    let tcp = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    assert!(tls::connect("localhost", tcp, None).await.is_err(), "full validation rejects a self-signed cert");
}
