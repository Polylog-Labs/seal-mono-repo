//! The installed binary has no runtime dependency on Node, the checkout
//! or a remote site. Serve only this explicit list of bundled assets.
pub(super) fn get(path: &str) -> Option<(&'static str, &'static [u8])> {
    macro_rules! app {
        ($file:literal) => {
            include_bytes!(concat!("../../../../apps/web/public/", $file))
        };
    }
    Some(match path {
        "/wallet.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../web/wallet.css"),
        ),
        "/seal.css" => (
            "text/css; charset=utf-8",
            include_bytes!("../../../../apps/web/src/styles.css"),
        ),
        "/seal.webp" => ("image/webp", app!("seal-brand-small.webp")),
        "/savings.webp" => ("image/webp", app!("illustrations/seal-savings.webp")),
        "/components/wave-still.svg" => (
            "image/svg+xml",
            include_bytes!("../../../../apps/web/src/components/wave-still.svg"),
        ),
        "/fonts/dm-sans.woff2" => ("font/woff2", app!("fonts/dm-sans.woff2")),
        "/fonts/manrope.woff2" => ("font/woff2", app!("fonts/manrope.woff2")),
        "/shared/fonts/onest-cyrillic.woff2" => (
            "font/woff2",
            include_bytes!("../../../../apps/shared/fonts/onest-cyrillic.woff2"),
        ),
        "/shared/fonts/manrope-latin-ext.woff2" => (
            "font/woff2",
            include_bytes!("../../../../apps/shared/fonts/manrope-latin-ext.woff2"),
        ),
        "/shared/fonts/dm-sans-latin-ext.woff2" => (
            "font/woff2",
            include_bytes!("../../../../apps/shared/fonts/dm-sans-latin-ext.woff2"),
        ),
        "/tokens/usdc.png" => ("image/png", app!("tokens/usdc.png")),
        "/tokens/usdt.png" => ("image/png", app!("tokens/usdt.png")),
        "/tokens/dai.png" => ("image/png", app!("tokens/dai.png")),
        "/tokens/weth.png" => ("image/png", app!("tokens/weth.png")),
        "/tokens/wsteth.png" => ("image/png", app!("tokens/wsteth.png")),
        "/tokens/wbtc.png" => ("image/png", app!("tokens/wbtc.png")),
        "/tokens/eurc.png" => ("image/png", app!("tokens/eurc.png")),
        "/tokens/pyusd.png" => ("image/png", app!("tokens/pyusd.png")),
        "/tokens/xaut.png" => ("image/png", app!("tokens/xaut.png")),
        "/licenses" => (
            "text/plain; charset=utf-8",
            concat!(
                include_str!("../../../../apps/web/public/fonts/dmsans-LICENSE.txt"),
                "\n",
                include_str!("../../../../apps/web/public/fonts/manrope-LICENSE.txt"),
                "\n",
                include_str!("../../../../apps/shared/fonts/onest-LICENSE.txt"),
                "\n",
                include_str!("../../../../apps/web/public/tokens/LICENSE.txt"),
            )
            .as_bytes(),
        ),
        _ => return None,
    })
}
