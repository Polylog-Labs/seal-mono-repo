//! The View menu changes WebKit's page zoom. Retain the chosen scale while
//! a narrow window temporarily needs a smaller one. Only the Mac has this menu.
use std::sync::Mutex;
use tauri::{AppHandle, Listener, Manager, WindowEvent, menu::MenuEvent};

const LEVELS: [u32; 8] = [80, 90, 100, 110, 125, 150, 175, 200];
const ACTUAL: usize = 2;

#[derive(Clone, Copy, PartialEq)]
pub struct Zoom {
    chosen: usize,
    limit: usize,
}

impl Default for Zoom {
    fn default() -> Self {
        Self {
            chosen: ACTUAL,
            limit: LEVELS.len() - 1,
        }
    }
}

impl Zoom {
    fn visible(self) -> usize {
        self.chosen.min(self.limit)
    }

    fn fit(&mut self, width: f64, height: f64) {
        // Keep the small phone layout usable even with the Mac title bar.
        self.limit = LEVELS
            .iter()
            .rposition(|&level| {
                let scale = f64::from(level) / 100.0;
                width >= 320.0 * scale && height >= 400.0 * scale
            })
            .unwrap_or(ACTUAL)
            .max(ACTUAL);
    }

    fn select(&mut self, id: &str) {
        match id {
            "seal-zoom-in" if self.visible() < self.limit => self.chosen = self.visible() + 1,
            "seal-zoom-out" => self.chosen = self.visible().saturating_sub(1),
            "seal-actual-size" => self.chosen = ACTUAL,
            _ => {}
        }
    }
}

fn update(app: &AppHandle, id: Option<&str>) {
    let Some(view) = app.get_webview_window("main") else {
        return;
    };
    let (Ok(size), Ok(scale)) = (view.inner_size(), view.scale_factor()) else {
        return;
    };
    let size = size.to_logical::<f64>(scale);
    let state = app.state::<Mutex<Zoom>>();
    let Ok(mut current) = state.lock() else {
        return;
    };
    let mut next = *current;
    next.fit(size.width, size.height);
    if let Some(id) = id {
        next.select(id);
    }
    if next == *current {
        return;
    }
    if next.visible() != current.visible()
        && view
            .set_zoom(f64::from(LEVELS[next.visible()]) / 100.0)
            .is_err()
    {
        return;
    }
    *current = next;
    drop(current);
    let Some(menus) = app.menu().and_then(|menu| menu.items().ok()) else {
        return;
    };
    for (id, enabled) in [
        ("seal-zoom-in", next.visible() < next.limit),
        ("seal-zoom-out", next.visible() > 0),
    ] {
        if let Some(item) = menus.iter().find_map(|menu| menu.as_submenu()?.get(id))
            && let Some(button) = item.as_menuitem()
        {
            let _ = button.set_enabled(enabled);
        }
    }
}

pub fn menu(app: &AppHandle, event: MenuEvent) {
    let id = event.id().as_ref();
    if matches!(id, "seal-zoom-in" | "seal-zoom-out" | "seal-actual-size") {
        update(app, Some(id));
    }
}

pub fn plus_shortcut(app: &tauri::App) {
    let handle = app.handle().clone();
    app.listen("seal-zoom-in", move |_| {
        update(&handle, Some("seal-zoom-in"))
    });
}

pub fn resize(window: &tauri::Window, event: &WindowEvent) {
    if matches!(
        event,
        WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. }
    ) {
        update(window.app_handle(), None);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounded_zoom_and_reset() {
        let mut zoom = Zoom::default();
        for (id, expected) in [
            ("seal-zoom-in", 200),
            ("seal-zoom-out", 80),
            ("seal-actual-size", 100),
        ] {
            for _ in 0..12 {
                zoom.select(id);
            }
            assert_eq!(LEVELS[zoom.visible()], expected);
        }
    }
    #[test]
    fn resizing_restores_the_preference_unless_changed() {
        let mut zoom = Zoom::default();
        for _ in 0..5 {
            zoom.select("seal-zoom-in");
        }
        zoom.fit(380.0, 600.0);
        assert_eq!(LEVELS[zoom.visible()], 110);
        zoom.select("seal-zoom-in");
        zoom.fit(1280.0, 600.0);
        assert_eq!(LEVELS[zoom.visible()], 150);
        zoom.fit(1280.0, 860.0);
        assert_eq!(LEVELS[zoom.visible()], 200);
        zoom.fit(380.0, 600.0);
        zoom.select("seal-zoom-out");
        zoom.fit(1280.0, 860.0);
        assert_eq!(LEVELS[zoom.visible()], 100);
    }
}
