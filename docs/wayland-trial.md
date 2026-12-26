# GNOME Wayland guide experiment

Follow-up to [#196](https://github.com/Valen-Team/open-skydive/issues/196) and [the device report](https://github.com/Valen-Team/open-skydive/pull/366). This file accompanies the experimental runner. The workflow is scoped to its own branch. All input and screen sharing were confined to an empty virtual desktop with a fictional GTK form and loopback model.

## Reproduction

Use the [hosted experiment](https://github.com/Valen-Team/open-skydive/tree/9e78e109ed0b5e2d9bdbd3e989f6f1ce8f237ce9) on a disposable Ubuntu 24.04 x64 VM. Its application source matches [363579f](https://github.com/Valen-Team/open-skydive/commit/363579f215d4f8230b27315b9d00014f39de0a84). In the [workflow](../.github/workflows/desktop-acceptance.yml) the job is named `wayland`. Its trigger and two harness filenames retain the earlier KDE names. This revision actually starts GNOME Shell 46 nested on Xvfb. The session has software rendering and no usable DRM render node. Only the shell runs with `NO_AT_BRIDGE=1` to keep shell controls out of the test. The app and GTK fixture use Wayland, with an active accessibility bus.

1. Grant ScreenCast for the test output with no input devices. Observe one nonblank 1280 × 800 frame. Confirm a new capture is refused after closing the session.
2. Start the installed DEB in Guide only, Single vision, with local reading on and sharing of control metadata off. Present a fresh GTK form. Swap the two Save panels after the snapshot. Check the read-only hit result and end desktop mode.
3. Start a second Guide only session with reading off. Submit a request to mark the first action. Observe the overlay from its own renderer and leave the application idle for five seconds before querying any geometry from the driver.

## What happened

The [split-session run](https://github.com/Valen-Team/open-skydive/actions/runs/51949242803/job/160617194812) passed the monitor, capture, dismissal and local reading checks. The app found two Save buttons and one protected region with no plaintext password. The stale hit returned `wayland_occlusion_unverified`. No clicks were recorded and desktop mode ended normally.

The second session displayed a visible SVG mark (approximately 110 × 23 pixels). The loopback service received an image without a control list or password text. The panel reported completion. The application then exited with `SIGTRAP` during the idle interval, **before** the driver requested geometry or shutdown. This narrows the timing recorded in the earlier report. It does not establish the cause of the crash or whether it affects an ordinary desktop.

Earlier traces include [window events](https://github.com/Valen-Team/open-skydive/actions/runs/51948261162/job/160614072477) and [an alternate geometry check](https://github.com/Valen-Team/open-skydive/actions/runs/51948884998/job/160616052068).

A [timing comparison](https://github.com/Valen-Team/open-skydive/actions/runs/51949619588/job/160618374373) increased the Wayland overlay capture settling interval from 24 to 300 ms. The guide still drew a mark and exited with the same signal before the idle interval finished. The experimental change was reverted. Leave #196 open until a packaged guide can finish this session without a crash.
