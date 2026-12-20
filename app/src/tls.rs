pub(crate) fn install_ring_provider_without_post_quantum() {
    #[allow(
        deprecated,
        reason = "rustls 0.23.48 deprecates the ring provider for lacking post-quantum groups; reqwest needs an installed provider and ring keeps the Windows build free of aws-lc-sys"
    )]
    let provider = rustls::crypto::ring::default_provider();
    let _ = provider.install_default();
}
