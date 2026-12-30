use super::*;
use crate::desktop_link::phone::Phone;
use crate::ssh_manager::{HostKeyTrustManager, SftpSession, SshManager, SshRoute};

struct Fixture(PathBuf);

impl Fixture {
    fn new() -> Self {
        let dir =
            std::env::temp_dir().join(format!("weterm-link-{}", crate::file_ops::unique_suffix()));
        std::fs::create_dir(&dir).unwrap();
        Self(dir)
    }

    fn store(&self, folder: &str) -> Arc<Store> {
        Arc::new(Store {
            dir: self.0.join(folder),
            ..Store::default()
        })
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn saved(store: &Store, endpoints: &[(&str, u16)]) {
    let items = endpoints
        .iter()
        .map(|(host, port)| {
            serde_json::json!({
                "name":"private nickname", "username":"private user", "keyPath":"never-share.pem",
                "host":host, "port":port, "authType":"key", "hasKeychainSecret":true,
            })
        })
        .collect::<Vec<_>>();
    crate::file_ops::atomic_write(
        &store.dir().unwrap().join("connections.json"),
        &serde_json::to_vec(&items).unwrap(),
    )
    .unwrap();
}

#[test]
fn health_checks_prioritize_new_addresses_and_remember_queued_refreshes() {
    let now = Instant::now();
    let addresses: Vec<_> = (1..=8)
        .map(|port| SocketAddr::from(([127, 0, 0, 1], port)))
        .collect();
    let mut health = HashMap::new();
    for (i, &address) in addresses.iter().enumerate() {
        let (seconds, available) = match i {
            0..=3 => (Some(31), Some(false)),
            4 => (Some(135), Some(true)),
            5 => (None, None),
            6 => (Some(14), Some(true)),
            _ => (Some(5), None),
        };
        health.insert(
            address,
            Health {
                checked: seconds.map(|s| now - Duration::from_secs(s)),
                available,
                lifetime: watch::channel(()).0,
            },
        );
    }
    let due = due_checks(&addresses, &mut health, false, now);
    assert_eq!(
        due,
        [
            addresses[5],
            addresses[4],
            addresses[0],
            addresses[1],
            addresses[2],
            addresses[3]
        ]
    );
    let forced = due_checks(&addresses, &mut health, true, now);
    assert_eq!(forced.last(), Some(&addresses[6]));
    assert!(!forced.contains(&addresses[7]));
    assert_eq!(health[&addresses[6]].available, None);
    assert_eq!(due_checks(&addresses, &mut health, false, now), forced);
}

#[test]
fn exports_only_unique_saved_ip_and_port_pairs() {
    let fixture = Fixture::new();
    let store = fixture.store("mac");
    saved(
        &store,
        &[
            ("192.168.1.8", 22),
            ("192.168.1.8", 22),
            ("192.168.1.8", 2022),
            ("2001:db8::1", 22),
            ("::", 22),
            ("224.0.0.1", 22),
            ("255.255.255.255", 22),
            ("0.0.0.0", 22),
            ("127.0.0.1", 0),
            ("example.com", 22),
            ("10.0.0.0/8", 22),
        ],
    );
    let entries: Vec<String> = saved_addresses(&store)
        .unwrap()
        .iter()
        .map(ToString::to_string)
        .collect();
    assert_eq!(
        entries,
        ["192.168.1.8:22", "192.168.1.8:2022", "[2001:db8::1]:22"]
    );
    std::fs::write(store.dir().unwrap().join("connections.json"), "{").unwrap();
    assert!(saved_addresses(&store).is_err());
}

#[test]
fn rejects_bad_codes_and_unsafe_or_mislabelled_relays() {
    let desktop = SecretKey::generate().public();
    let ticket = Ticket {
        desktop,
        token: [9; TOKEN_BYTES],
        profile: Profile::new(LinkMode::Custom, "https://relay.example.test:444/").unwrap(),
    };
    let code = ticket.encode().unwrap();
    let parsed = Ticket::decode(&code).unwrap();
    assert_eq!(parsed.desktop, desktop);
    assert_eq!(parsed.token, ticket.token);
    assert_eq!(parsed.profile, ticket.profile);
    for invalid in [
        "",
        "WT1.",
        "WT1.bad-data",
        "WT2.AA",
        "https://example.test",
        &"a".repeat(2048),
    ] {
        assert!(Ticket::decode(invalid).is_err());
    }
    for invalid in [
        "http://relay.example.test",
        "https://a:b@example.test",
        "https://relay.example.test/a",
        "https://relay.example.test?q=abc",
        "https://relay.example.test/#abc",
        "https://example.test:0",
    ] {
        assert!(parse_relay(invalid).is_err(), "{invalid}");
    }
    let mut forged = ticket.profile;
    forged.mode = LinkMode::Smart;
    assert!(forged.validate().is_err());
}

#[tokio::test]
async fn frame_and_pairing_storage_are_bounded_and_separate_from_secrets() {
    let size = (MAX_FRAME as u32 + 1).to_be_bytes();
    assert!(read_frame::<_, Request>(&mut size.as_slice())
        .await
        .is_err());
    assert!(read_frame::<_, Request>(&mut &[0u8, 0, 0, 1][..])
        .await
        .is_err());
    let fixture = Fixture::new();
    let store = fixture.store("phone");
    let identity = SecretKey::generate();
    let peer = SecretKey::generate().public();
    store
        .create(
            &Pairing {
                identity: identity.public(),
                peer,
                enabled: true,
                targets: vec![],
                profile: Profile::new(LinkMode::Custom, "https://relay.example.test/").unwrap(),
                direct_only: false,
            },
            &identity,
        )
        .unwrap();
    assert!(!std::fs::read_to_string(store.path().unwrap())
        .unwrap()
        .contains(&URL_SAFE_NO_PAD.encode(identity.to_bytes())));
    assert!(store.key(peer).is_err());
    assert_eq!(store.load().unwrap().unwrap().peer, peer);
    store.forget().unwrap();
    assert!(store.load().unwrap().is_none());
    assert!(store.key(identity.public()).is_err());
}

async fn local_address(host: &Host) -> SocketAddr {
    let ep = host.service.lock().await.as_ref().unwrap().endpoint.clone();
    let sockets = ep.bound_sockets();
    assert!(sockets.iter().all(|a| a.ip().is_loopback()));
    sockets[0]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires isolated loopback sshd and local UDP sockets"]
async fn paired_mac_streams_ssh_and_sftp_and_revokes_live_access() {
    assert!(std::env::var("WETERM_DATA_DIR").is_ok());
    let port = std::env::var("WETERM_TEST_SSH_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let fixture = Fixture::new();
    let mac = fixture.store("mac");
    let host = Host {
        store: mac.clone(),
        ..Host::default()
    };
    saved(&mac, &[("127.0.0.1", port), ("example.test", 22)]);
    let relay = Some("https://relay.example.test/".to_string());
    let code = host
        .invite(LinkMode::Custom, relay.clone())
        .await
        .unwrap()
        .code;
    assert_eq!(
        Ticket::decode(&code).unwrap().profile.addresses,
        [local_address(&host).await]
    );
    let other = Phone::test_client(fixture.store("other"));
    let mut wrong = Ticket::decode(&code).unwrap();
    wrong.token[0] ^= 1;
    assert!(other.pair(&wrong.encode().unwrap(), false).await.is_err());
    assert!(mac.load().unwrap().is_none());
    host.service
        .lock()
        .await
        .as_ref()
        .unwrap()
        .auth
        .lock()
        .unwrap()
        .invitation
        .as_mut()
        .unwrap()
        .1 = Instant::now();
    assert!(other.pair(&code, false).await.is_err());
    assert!(mac.load().unwrap().is_none());

    let code = host
        .invite(LinkMode::Custom, relay.clone())
        .await
        .unwrap()
        .code;
    assert_eq!(
        Ticket::decode(&code).unwrap().profile.addresses,
        [local_address(&host).await]
    );
    let sleeping = Phone::test_client(fixture.store("after-sleep"));
    host.service
        .lock()
        .await
        .as_ref()
        .unwrap()
        .auth
        .lock()
        .unwrap()
        .invitation
        .as_mut()
        .unwrap()
        .2 = SystemTime::now();
    assert!(sleeping.pair(&code, false).await.is_err());
    assert!(mac.load().unwrap().is_none());
    assert!(mac.key.lock().unwrap().is_none());

    let code = host.invite(LinkMode::Custom, relay).await.unwrap().code;
    assert_eq!(
        Ticket::decode(&code).unwrap().profile.addresses,
        [local_address(&host).await]
    );
    let mobile = fixture.store("phone");
    let (closed, mut events) = tokio::sync::mpsc::unbounded_channel();
    let phone = Phone::test_client(mobile.clone()).with_close_handler(move |id| {
        let _ = closed.send(id);
    });
    let status = phone.pair(&code, false).await.unwrap();
    let connection_id = serde_json::to_value(&status).unwrap()["connectionId"]
        .as_u64()
        .unwrap();
    let serialized = serde_json::to_string(&status).unwrap();
    assert!(!serialized.contains("private"));
    assert!(!serialized.contains(".pem"));
    let stored = mobile.load().unwrap().unwrap();
    let id = stored.peer.to_string();
    assert_eq!(stored.targets.len(), 1);
    assert_eq!(stored.targets[0].address(), addr);
    assert!(host.status().await.unwrap().connected);
    assert!(
        host.stop(false, true).await.is_err(),
        "closing the QR must not disable a paired phone"
    );
    let other = Phone::test_client(fixture.store("other"));
    assert!(
        other.pair(&code, false).await.is_err(),
        "replayed invitation"
    );
    assert!(matches!(
        phone
            .test_request(Request::Pair(Ticket::decode(&code).unwrap().token))
            .await
            .unwrap(),
        Reply::Denied
    ));

    let sentinel = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let denied = sentinel.local_addr().unwrap();
    assert!(phone.route(&id, "127.0.0.1", denied.port()).await.is_err());
    assert!(phone.route("wrong-mac", "127.0.0.1", port).await.is_err());
    assert!(matches!(
        phone.test_request(Request::Open(denied)).await.unwrap(),
        Reply::Denied
    ));
    assert!(
        timeout(Duration::from_millis(150), sentinel.accept())
            .await
            .is_err(),
        "unlisted port received a connection"
    );
    // A saved port with a non-SSH greeting must never receive client data.
    saved(&mac, &[("127.0.0.1", port), ("127.0.0.1", denied.port())]);
    let fake = tokio::spawn(async move {
        let (mut socket, _) = sentinel.accept().await.unwrap();
        socket.write_all(b"HTTP/1.0 200 OK\r\n\r\n").await.unwrap();
        socket.shutdown().await.unwrap();
        let mut input = Vec::new();
        socket.read_to_end(&mut input).await.unwrap();
        assert!(input.is_empty());
    });
    assert!(matches!(
        phone.test_request(Request::Open(denied)).await.unwrap(),
        Reply::Unavailable
    ));
    fake.await.unwrap();
    let catalog = phone
        .test_request(Request::List { refresh: false })
        .await
        .unwrap();
    let Reply::Targets(entries) = catalog else {
        panic!("expected address list")
    };
    assert_eq!(
        entries
            .iter()
            .find(|t| t.address() == denied)
            .unwrap()
            .available,
        Some(false)
    );
    saved(&mac, &[("127.0.0.1", port)]);

    let route = SshRoute::Desktop(Arc::new(phone.route(&id, "127.0.0.1", port).await.unwrap()));
    let mut shell = tokio::task::spawn_blocking(move || {
        let manager = HostKeyTrustManager::default();
        let probe = manager.probe("127.0.0.1", port, &route).unwrap();
        assert!(!probe.known, "a link must not inherit direct host trust");
        manager
            .confirm(probe.challenge_id.as_deref().unwrap(), true)
            .unwrap();
        assert!(manager.probe("127.0.0.1", port, &route).unwrap().known);
        let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
        let user = std::env::var("USER").unwrap();
        let mut shell =
            SshManager::create_connection("127.0.0.1", port, &user, None, Some(&key), &route)
                .unwrap();
        let (transfer, quick) =
            SftpSession::connect_pair("127.0.0.1", port, &user, None, Some(&key), &route).unwrap();
        assert!(quick
            .sftp()
            .unwrap()
            .realpath(std::path::Path::new("."))
            .is_ok());
        assert_eq!(quick.execute("printf link-ok").unwrap(), "link-ok");
        let sftp = transfer.sftp().unwrap();
        let temp = crate::data_dir().unwrap().join("through-mac.txt");
        let bytes = b"isolated SFTP through the paired Mac";
        crate::ssh_manager::upload_one(
            &sftp,
            &mut &bytes[..],
            temp.to_str().unwrap(),
            &std::sync::atomic::AtomicBool::new(false),
            |_| {},
        )
        .unwrap();
        assert_eq!(std::fs::read(&temp).unwrap(), bytes);
        shell.shell_write("printf 'weterm-%s\\n' bridge\r").unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut output = String::new();
        while Instant::now() < deadline && !output.contains("weterm-bridge") {
            output.push_str(&shell.shell_read().unwrap());
            std::thread::sleep(Duration::from_millis(30));
        }
        assert!(output.contains("weterm-bridge"));
        shell
    })
    .await
    .unwrap();
    saved(&mac, &[]);
    host.saved_changed().await;
    tokio::task::spawn_blocking(move || {
        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            if shell.shell_read().is_err() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("removing an IP did not terminate the existing shell");
    })
    .await
    .unwrap();
    assert!(matches!(
        phone.test_request(Request::Open(addr)).await.unwrap(),
        Reply::Denied
    ));
    assert!(
        events.try_recv().is_err(),
        "removing an address must not close the entire link"
    );
    host.stop(false, false).await.unwrap();
    let closed_id = timeout(Duration::from_secs(2), events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(u64::from(closed_id), connection_id);
    assert!(!mac.load().unwrap().unwrap().enabled);
    let offline = serde_json::to_value(phone.status(false, false).await.unwrap()).unwrap();
    assert_eq!(offline["connected"], false);
    assert_eq!(offline["targets"][0]["port"], port);
    host.restore().await;
    assert!(!host.status().await.unwrap().running);
    host.resume(true).await.unwrap();
    assert!(host.status().await.unwrap().running);
    host.stop(true, false).await.unwrap();
    // An automatic reconnect to a stopped Mac must not stall an offline
    // unpair action behind the network timeout.
    timeout(Duration::from_secs(3), async {
        let (_, forgotten) = tokio::join!(biased; phone.status(true, false), phone.forget());
        forgotten.unwrap();
    })
    .await
    .expect("local unpair waited for network");
    assert!(events.try_recv().is_err(), "only one close per connection");
    assert!(mac.load().unwrap().is_none());
    assert!(mobile.load().unwrap().is_none());
    if std::env::var("WETERM_TEST_NATIVE_LINK").as_deref() == Ok("1") {
        verify_native_link(port).await;
    }
    if std::env::var("WETERM_TEST_RELAY_ONLY").as_deref() == Ok("1") {
        verify_relay_only(port).await;
    }
}

// Explicit opt-in only. Use fresh identities and a single loopback sshd.
// Both endpoints have IP transports disabled, so the encrypted SSH handshake
// and the remote command have to pass through the configured relay.
async fn verify_relay_only(port: u16) {
    let fixture = Fixture::new();
    let store = |folder: &str| {
        Arc::new(Store {
            dir: fixture.0.join(folder),
            network: TestNetwork::RelayOnly,
            ..Store::default()
        })
    };
    let host = Host {
        store: store("mac"),
        ..Host::default()
    };
    saved(&host.store, &[("127.0.0.1", port)]);
    let custom = std::env::var("WETERM_TEST_RELAY_URL").ok();
    let mode = if custom.is_some() {
        LinkMode::Custom
    } else {
        LinkMode::Smart
    };
    let invite = host.invite(mode, custom).await.unwrap();
    let id = Ticket::decode(&invite.code).unwrap().desktop.to_string();
    let phone = Phone::test_client(store("phone"));
    let status = serde_json::to_value(phone.pair(&invite.code, false).await.unwrap()).unwrap();
    assert_eq!(status["path"]["transport"], "relay");
    assert!(status["path"]["rttMs"].is_u64());
    assert_eq!(status["canRestrict"], false);
    assert!(phone.restrict(true).await.is_err());
    let route = SshRoute::Desktop(Arc::new(phone.route(&id, "127.0.0.1", port).await.unwrap()));
    {
        let service = host.service.lock().await;
        let current = service.as_ref().unwrap();
        assert!(current.endpoint.bound_sockets().is_empty());
        let auth = current.auth.lock().unwrap();
        let conn = auth.connection.as_ref().unwrap();
        assert!(conn.paths().iter().any(|p| p.is_selected() && p.is_relay()));
    }
    tokio::task::spawn_blocking(move || {
        let trust = HostKeyTrustManager::default();
        let probe = trust.probe("127.0.0.1", port, &route).unwrap();
        trust
            .confirm(probe.challenge_id.as_deref().unwrap(), true)
            .unwrap();
        let user = std::env::var("USER").unwrap();
        let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
        let _shell =
            SshManager::create_connection("127.0.0.1", port, &user, None, Some(&key), &route)
                .unwrap();
        let (transfer, browse) =
            SftpSession::connect_pair("127.0.0.1", port, &user, None, Some(&key), &route).unwrap();
        let home = std::path::Path::new(".");
        assert_eq!(
            transfer.sftp().unwrap().realpath(home).unwrap(),
            browse.sftp().unwrap().realpath(home).unwrap()
        );
        assert_eq!(browse.execute("printf relay-only").unwrap(), "relay-only");
    })
    .await
    .unwrap();
    host.stop(true, false).await.unwrap();
    phone.forget().await.unwrap();
}

#[test]
fn v1_pairings_and_codes_migrate_without_enabling_unapproved_relays() {
    let fixture = Fixture::new();
    let store = fixture.store("v1");
    let peer = SecretKey::generate().public();
    let public_url = RelayMode::Default.relay_map().urls::<Vec<_>>()[0].to_string();
    for (public, url, mode) in [
        (false, "https://relay.example.test/", LinkMode::Custom),
        (true, public_url.as_str(), LinkMode::Smart),
    ] {
        let mut bytes = peer.as_bytes().to_vec();
        bytes.extend_from_slice(&[8; TOKEN_BYTES]);
        bytes.push(u8::from(public));
        bytes.extend_from_slice(url.as_bytes());
        let ticket = Ticket::decode(&format!("WT1.{}", URL_SAFE_NO_PAD.encode(bytes))).unwrap();
        let old = serde_json::json!({
            "peer":peer, "identity":SecretKey::generate().public(),
            "relay": {"url":url, "public":public}, "enabled":false,
        });
        crate::file_ops::atomic_write(&store.path().unwrap(), &serde_json::to_vec(&old).unwrap())
            .unwrap();
        let record = store.load().unwrap().unwrap();
        assert_eq!(record.profile, ticket.profile);
        assert_eq!(record.profile.mode, mode);
        assert!(!record.enabled);
        assert!(record.profile.peer_addr(peer, true).is_err());
        store.save(&record).unwrap();
        assert_eq!(store.load().unwrap().unwrap().profile, record.profile);
    }
}

#[test]
fn profiles_pin_relay_sets_and_direct_only_strips_every_relay_hint() {
    let id = SecretKey::generate().public();
    let addr: SocketAddr = "[2001:db8::7]:30123".parse().unwrap();
    let urls = "https://relay1.example.test\nhttps://relay2.example.test:443/\nhttps://relay1.example.test/";
    assert!(Profile::new(LinkMode::Smart, urls).is_err());
    assert!(Profile::new(LinkMode::Direct, urls).is_err());
    assert!(Profile::new(LinkMode::Custom, "  ").is_err());
    assert!(Profile::new(
        LinkMode::Custom,
        "https://a\nhttps://b\nhttps://c\nhttps://d"
    )
    .is_err());
    let mut custom = Profile::new(LinkMode::Custom, urls).unwrap();
    custom.addresses.push(addr);
    let ticket = Ticket {
        desktop: id,
        token: [0; TOKEN_BYTES],
        profile: custom.clone(),
    };
    let code = ticket.encode().unwrap();
    assert!(code.starts_with("WT2."));
    assert_eq!(Ticket::decode(&code).unwrap().profile, custom);
    assert_eq!(custom.peer_addr(id, false).unwrap().relay_urls().count(), 2);
    let strict = custom.peer_addr(id, true).unwrap();
    assert_eq!(strict.relay_urls().count(), 0);
    assert_eq!(strict.ip_addrs().copied().collect::<Vec<_>>(), [addr]);
    let mut direct = Profile::new(LinkMode::Direct, "").unwrap();
    assert!(direct.validate().is_err());
    for bad in [
        "0.0.0.0:22",
        "224.0.0.1:123",
        "192.168.1.1:0",
        "[fe80::1]:42",
    ] {
        direct.addresses = vec![bad.parse().unwrap()];
        assert!(direct.validate().is_err(), "unsafe IP hint {bad}");
    }
    direct.addresses = vec![addr];
    assert_eq!(direct.peer_addr(id, false).unwrap().relay_urls().count(), 0);
    direct.relays = custom.relays;
    assert!(direct.validate().is_err());
    assert!(direct.peer_addr(id, true).is_err());
}

#[test]
fn long_multi_interface_ticket_stays_scannable_and_preserves_both_families() {
    let long = format!(
        "https://{}.{}.{}.example.test",
        "a".repeat(58),
        "b".repeat(56),
        "c".repeat(45)
    );
    let mut profile = Profile::new(
        LinkMode::Custom,
        &format!("{long}\n{}", long.replace('a', "d")),
    )
    .unwrap();
    profile
        .addresses
        .push("192.168.100.185:56123".parse().unwrap());
    for i in 1..8 {
        profile.addresses.push(
            format!("[2001:db8:abcd:abcd:abcd:abcd:abcd:fff{i}]:61234")
                .parse()
                .unwrap(),
        );
    }
    let code = Ticket {
        desktop: SecretKey::generate().public(),
        token: [3; TOKEN_BYTES],
        profile,
    }
    .encode()
    .unwrap();
    assert!(code.len() <= 904);
    let parsed = Ticket::decode(&code).unwrap();
    assert_eq!(parsed.profile.relays.len(), 2);
    assert!(parsed.profile.addresses.iter().any(SocketAddr::is_ipv4));
    assert!(parsed.profile.addresses.iter().any(SocketAddr::is_ipv6));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn link_modes_switch_without_losing_identity_and_clear_stale_path_on_close() {
    for mode in [LinkMode::Smart, LinkMode::Direct, LinkMode::Custom] {
        let fixture = Fixture::new();
        let host = Host {
            store: fixture.store("host"),
            ..Host::default()
        };
        let store = fixture.store("phone");
        let phone = Phone::test_client(store.clone());
        let urls = (mode == LinkMode::Custom)
            .then(|| "https://one.example.test\nhttps://two.example.test".into());
        let invite = host.invite(mode, urls).await.unwrap();
        let paired = serde_json::to_value(phone.pair(&invite.code, false).await.unwrap()).unwrap();
        assert_eq!(paired["mode"], serde_json::to_value(mode).unwrap());
        assert_eq!(paired["path"]["transport"], "direct");
        assert!(paired["path"]["rttMs"].is_u64());
        assert_eq!(paired["canRestrict"], mode != LinkMode::Direct);
        assert_eq!(paired["directOnly"], mode == LinkMode::Direct);
        assert_eq!(
            paired["relays"].as_array().unwrap().len(),
            if mode == LinkMode::Custom { 2 } else { 0 }
        );
        let original = store.load().unwrap().unwrap();
        let mac_port = local_address(&host).await.port();
        if mode == LinkMode::Direct {
            assert!(phone.restrict(false).await.is_err());
        } else {
            let restricted = serde_json::to_value(phone.restrict(true).await.unwrap()).unwrap();
            assert_eq!(restricted["path"]["transport"], "direct");
            assert_eq!(restricted["directOnly"], true);
            assert_ne!(restricted["connectionId"], paired["connectionId"]);
            let after = store.load().unwrap().unwrap();
            assert!(after.direct_only);
            assert_eq!(after.identity, original.identity);
            assert_eq!(after.profile, original.profile);
            let restored = serde_json::to_value(phone.restrict(false).await.unwrap()).unwrap();
            assert_eq!(restored["directOnly"], false);
            assert_eq!(restored["mode"], paired["mode"]);
        }
        let connected = host.status().await.unwrap();
        assert_eq!(
            connected.path.unwrap().transport,
            network::Transport::Direct
        );
        host.stop(false, false).await.unwrap();
        let offline = serde_json::to_value(phone.status(false, false).await.unwrap()).unwrap();
        assert_eq!(offline["connected"], false);
        assert_eq!(offline["path"], serde_json::Value::Null);
        host.resume(true).await.unwrap();
        assert_eq!(local_address(&host).await.port(), mac_port);
        let resumed = serde_json::to_value(phone.status(true, false).await.unwrap()).unwrap();
        assert_eq!(resumed["path"]["transport"], "direct");
        host.stop(true, false).await.unwrap();
        phone.forget().await.unwrap();
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn quitting_notifies_phone_and_relaunch_preserves_the_pairing() {
    let fixture = Fixture::new();
    let store = fixture.store("host");
    let host = Host {
        store: store.clone(),
        ..Host::default()
    };
    let (closed, mut events) = tokio::sync::mpsc::unbounded_channel();
    let phone = Phone::test_client(fixture.store("phone")).with_close_handler(move |id| {
        let _ = closed.send(id);
    });
    let invite = host.invite(LinkMode::Direct, None).await.unwrap();
    let live = serde_json::to_value(phone.pair(&invite.code, false).await.unwrap()).unwrap();
    let original_address = local_address(&host).await;
    // A still-draining accept/stream task can retain the last clone of the
    // old endpoint past close(). Exercise that overlap deterministically.
    let draining = host.service.lock().await.as_ref().unwrap().endpoint.clone();
    let record = std::fs::read(store.path().unwrap()).unwrap();
    host.shutdown().await;
    let id = timeout(Duration::from_secs(1), events.recv())
        .await
        .expect("the phone should receive a QUIC close without a status poll")
        .unwrap();
    assert_eq!(live["connectionId"], id);
    assert!(!host.status().await.unwrap().running);
    assert_eq!(std::fs::read(store.path().unwrap()).unwrap(), record);
    let restarted = Host {
        store,
        ..Host::default()
    };
    tokio::join!(restarted.restore(), async move {
        tokio::time::sleep(Duration::from_millis(50)).await;
        drop(draining);
    });
    let status = restarted.status().await.unwrap();
    assert!(status.running, "restore failed: {:?}", status.error);
    assert_eq!(local_address(&restarted).await, original_address);
    let again = serde_json::to_value(phone.status(true, false).await.unwrap()).unwrap();
    assert_eq!(
        again["connected"], true,
        "reconnect failed: {}",
        again["error"]
    );
    assert_eq!(again["desktopId"], live["desktopId"]);
    assert_ne!(again["connectionId"], live["connectionId"]);
    assert_eq!(again["path"]["transport"], "direct");
    restarted.stop(true, false).await.unwrap();
    phone.forget().await.unwrap();
}

// Exercise the same IP transports and addresses as the shipped clients, with
// no mocked socket or test address override. Uses a disposable pairing only.
async fn verify_native_link(port: u16) {
    for mode in [LinkMode::Direct, LinkMode::Smart] {
        let fixture = Fixture::new();
        let store = |folder: &str| {
            Arc::new(Store {
                dir: fixture.0.join(folder),
                network: TestNetwork::Native,
                ..Store::default()
            })
        };
        let host = Host {
            store: store("mac"),
            ..Host::default()
        };
        saved(&host.store, &[("127.0.0.1", port)]);
        let code = host.invite(mode, None).await.unwrap().code;
        let ticket = Ticket::decode(&code).unwrap();
        assert!(!ticket.profile.addresses.is_empty());
        assert!(ticket
            .profile
            .addresses
            .iter()
            .all(|a| !a.ip().is_loopback()));
        if mode == LinkMode::Direct {
            assert!(ticket.profile.relays.is_empty());
        }
        let phone = Phone::test_client(store("phone"));
        let status = serde_json::to_value(phone.pair(&code, false).await.unwrap()).unwrap();
        assert_eq!(status["path"]["transport"], "direct", "{mode:?}");
        assert!(status["path"]["rttMs"].is_u64());
        let peer = ticket.desktop.to_string();
        let route = SshRoute::Desktop(Arc::new(
            phone.route(&peer, "127.0.0.1", port).await.unwrap(),
        ));
        tokio::task::spawn_blocking(move || {
            let trust = HostKeyTrustManager::default();
            let probe = trust.probe("127.0.0.1", port, &route).unwrap();
            trust
                .confirm(probe.challenge_id.as_deref().unwrap(), true)
                .unwrap();
            let key = std::env::var("WETERM_TEST_SSH_KEY").unwrap();
            let user = std::env::var("USER").unwrap();
            let session =
                SftpSession::connect("127.0.0.1", port, &user, None, Some(&key), &route).unwrap();
            assert_eq!(
                session.execute("printf native-direct").unwrap(),
                "native-direct"
            );
        })
        .await
        .unwrap();
        if mode == LinkMode::Smart {
            let strict = serde_json::to_value(phone.restrict(true).await.unwrap()).unwrap();
            assert_eq!(strict["directOnly"], true);
            assert_eq!(strict["path"]["transport"], "direct");
        }
        host.stop(false, false).await.unwrap();
        host.resume(true).await.unwrap();
        let resumed = serde_json::to_value(phone.status(true, false).await.unwrap()).unwrap();
        assert_eq!(resumed["path"]["transport"], "direct");
        let auth = host
            .service
            .lock()
            .await
            .as_ref()
            .unwrap()
            .auth
            .lock()
            .unwrap()
            .connection
            .clone()
            .unwrap();
        assert!(auth.paths().iter().any(|p| p.is_ip() && p.is_selected()));
        if mode == LinkMode::Direct {
            assert!(!auth.paths().iter().any(|p| p.is_relay()));
        } else {
            // This diagnostic clone would keep the old UDP socket alive
            // across the entire simulated outage, unlike a real restart.
            drop(auth);
            verify_fallback(&host, &phone, ticket.desktop).await;
        }
        host.stop(true, false).await.unwrap();
        phone.forget().await.unwrap();
    }
}

// Keep the pairing and phone's production network stack intact. Re-open only
// the Mac without UDP, then restore its UDP sockets. This exercises fallback
// with stale IP candidates, the no-relay boundary, and home relay rediscovery.
async fn verify_fallback(host: &Host, phone: &Phone, id: EndpointId) {
    let addresses = host.store.load().unwrap().unwrap().profile.addresses;
    host.stop(false, false).await.unwrap();
    let blocked = Host {
        store: Arc::new(Store {
            dir: host.store.dir.clone(),
            key: Mutex::new(Some(host.store.key(id).unwrap())),
            network: TestNetwork::RelayOnly,
            ..Store::default()
        }),
        ..Host::default()
    };
    blocked.resume(true).await.unwrap();
    let endpoint = blocked
        .service
        .lock()
        .await
        .as_ref()
        .unwrap()
        .endpoint
        .clone();
    assert!(endpoint.bound_sockets().is_empty());
    timeout(Duration::from_secs(20), endpoint.online())
        .await
        .unwrap();
    let fallback = serde_json::to_value(phone.restrict(false).await.unwrap()).unwrap();
    assert_eq!(fallback["mode"], "smart");
    assert_eq!(fallback["path"]["transport"], "relay", "{fallback}");
    assert!(fallback["path"]["rttMs"].is_u64());
    let failed = serde_json::to_value(phone.restrict(true).await.unwrap()).unwrap();
    assert_eq!(failed["directOnly"], true);
    assert_eq!(failed["connected"], false);
    assert_eq!(failed["path"], serde_json::Value::Null);
    assert_eq!(failed["error"], network::DIRECT_UNAVAILABLE);
    assert!(!blocked.status().await.unwrap().connected);
    let restored = serde_json::to_value(phone.restrict(false).await.unwrap()).unwrap();
    assert_eq!(restored["path"]["transport"], "relay", "{restored}");
    blocked.stop(false, false).await.unwrap();
    drop(endpoint);
    host.resume(true).await.unwrap();
    let restored_endpoint = host.service.lock().await.as_ref().unwrap().endpoint.clone();
    assert_eq!(
        host.store.load().unwrap().unwrap().profile.addresses,
        addresses,
        "the Mac should reclaim its advertised UDP ports after a relay-only outage"
    );
    assert!(
        !restored_endpoint.bound_sockets().is_empty(),
        "Mac did not restore UDP"
    );
    // The first status reply may still use the old relay path while iroh
    // validates the restored UDP path. A later upgrade must not redial.
    let resumed = serde_json::to_value(phone.status(true, false).await.unwrap()).unwrap();
    assert_eq!(resumed["desktopId"], id.to_string());
    assert!(resumed["connected"].as_bool().unwrap(), "{resumed}");
    let started = Instant::now();
    loop {
        let next = serde_json::to_value(phone.status(false, false).await.unwrap()).unwrap();
        assert_eq!(next["connectionId"], resumed["connectionId"]);
        if next["path"]["transport"] == "direct" {
            eprintln!(
                "Recovered from {:?} to direct after {:?} without redial",
                resumed["path"],
                started.elapsed()
            );
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "no direct upgrade from {:?}",
            next["path"]
        );
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    let restricted = serde_json::to_value(phone.restrict(true).await.unwrap()).unwrap();
    assert_eq!(restricted["path"]["transport"], "direct");
    assert_eq!(restricted["directOnly"], true);
}

#[tokio::test]
async fn occupied_ticket_port_never_silently_gives_a_relay_only_endpoint() {
    let fixture = Fixture::new();
    let store = fixture.store("port-conflict");
    let busy = std::net::UdpSocket::bind("127.0.0.1:0").unwrap();
    let address = busy.local_addr().unwrap();
    for mode in [LinkMode::Smart, LinkMode::Custom, LinkMode::Direct] {
        let urls = if mode == LinkMode::Custom {
            "https://relay.example.test/"
        } else {
            ""
        };
        let mut profile = Profile::new(mode, urls).unwrap();
        profile.addresses = vec![address];
        let key = SecretKey::generate();
        let result = store.bind(key.clone(), &profile, true, false).await;
        if mode == LinkMode::Direct {
            assert!(
                result.is_err(),
                "no directory to announce a new direct-only port"
            );
        } else {
            let endpoint = result.unwrap();
            assert_eq!(endpoint.id(), key.public());
            let sockets = endpoint.bound_sockets();
            assert_eq!(sockets.len(), 1);
            assert_ne!(sockets[0], address);
            endpoint.close().await;
        }
    }
}
