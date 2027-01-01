"""MudiUI unit tests — stdlib unittest only (no pytest on the box or the dev machine).

Run from the repo root:  python3 -m unittest discover -s tests -v
"""
import contextlib
import io
import os
import re
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
import unittest

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "lcd"))
import mudi  # noqa: E402


def all_bg(img):
    """True if nothing was painted — every pixel is still the theme background.

    Uses numpy (already a hard dependency of mudi) rather than Image.getdata(), which is
    deprecated in Pillow 12 and removed in Pillow 14."""
    return bool((np.asarray(img) == mudi.Theme.BG).all())


class TestStyleRegistry(unittest.TestCase):
    def test_registry_order_drives_the_stepper(self):
        self.assertEqual(list(mudi.GAUGE_STYLES), ["hero", "arc"])

    def test_registry_maps_slugs_to_classes(self):
        self.assertIs(mudi.GAUGE_STYLES["hero"], mudi.HeroGraph)
        self.assertIs(mudi.GAUGE_STYLES["arc"], mudi.ArcGauge)

    def test_styles_have_labels(self):
        self.assertEqual(mudi.HeroGraph.LABEL, "Hero")
        self.assertEqual(mudi.ArcGauge.LABEL, "Arc")

    def test_hero_supplies_history_arc_does_not(self):
        self.assertTrue(mudi.HeroGraph.SUPPLIES_HISTORY)
        self.assertFalse(mudi.ArcGauge.SUPPLIES_HISTORY)

    def test_slot_geometry(self):
        self.assertEqual(
            (mudi.HeroGraph.TOP, mudi.HeroGraph.HEIGHT, mudi.HeroGraph.STACK_Y), (32, 118, 172))
        self.assertEqual(
            (mudi.ArcGauge.TOP, mudi.ArcGauge.HEIGHT, mudi.ArcGauge.STACK_Y), (42, 100, 150))

    def test_both_styles_subclass_gauge(self):
        self.assertTrue(issubclass(mudi.HeroGraph, mudi.Gauge))
        self.assertTrue(issubclass(mudi.ArcGauge, mudi.Gauge))


class TestGraphStyleSetting(unittest.TestCase):
    def test_default_is_hero(self):
        self.assertEqual(mudi.Settings.DEFAULTS["graph_style"], "hero")

    def test_gauge_cls_resolves_from_settings(self):
        a = mudi.MockApp()
        a.settings.vals["graph_style"] = "arc"
        self.assertIs(a.gauge_cls(), mudi.ArcGauge)
        a.settings.vals["graph_style"] = "hero"
        self.assertIs(a.gauge_cls(), mudi.HeroGraph)

    def test_gauge_cls_falls_back_to_hero_on_junk(self):
        a = mudi.MockApp()
        a.settings.vals["graph_style"] = "not-a-style"
        self.assertIs(a.gauge_cls(), mudi.HeroGraph)


class TestMockApp(unittest.TestCase):
    def test_serves_mock_data_to_subscribers(self):
        seen = []
        mudi.MockApp().subscribe("signal.rsrp", seen.append)
        self.assertEqual(seen, [mudi.MOCK_DATA["signal.rsrp"]])

    def test_unknown_key_is_a_no_op(self):
        seen = []
        mudi.MockApp().subscribe("nope.nothing", seen.append)
        self.assertEqual(seen, [])


METRIC_PAGES = ("SignalPage", "WifiPage", "SystemPage", "EthernetPage")


def build_page(name, style):
    a = mudi.MockApp()
    a.settings.vals["graph_style"] = style
    return getattr(mudi, name)(a)


def only(page, cls):
    """The page's single widget of type cls (fails loudly if there isn't exactly one)."""
    found = [w for w in page.widgets if isinstance(w, cls)]
    assert len(found) == 1, "expected 1 %s, got %d" % (cls.__name__, len(found))
    return found[0]


class TestMetricPageLayout(unittest.TestCase):
    def test_all_metric_pages_subclass_metricpage(self):
        for name in METRIC_PAGES:
            self.assertTrue(issubclass(getattr(mudi, name), mudi.MetricPage), name)

    def test_page_builds_the_selected_style(self):
        for style, cls in (("hero", mudi.HeroGraph), ("arc", mudi.ArcGauge)):
            for name in METRIC_PAGES:
                self.assertIsInstance(only(build_page(name, style), mudi.Gauge), cls,
                                      "%s / %s" % (name, style))

    def test_hero_layout_matches_todays_signal_page(self):
        for name in METRIC_PAGES:
            p = build_page(name, "hero")
            self.assertEqual(only(p, mudi.StatsRow).y, 172, name)
            self.assertEqual(only(p, mudi.InfoPanel).y, 208, name)
            self.assertEqual([w for w in p.widgets if isinstance(w, mudi.Trace)], [], name)

    def test_arc_layout(self):
        for name in METRIC_PAGES:
            p = build_page(name, "arc")
            self.assertEqual(only(p, mudi.StatsRow).y, 150, name)
            self.assertEqual(only(p, mudi.InfoPanel).y, 186, name)
            trace = only(p, mudi.Trace)
            self.assertEqual((trace.y, trace.h), (270, 36), name)

    def test_arc_trace_graphs_the_pages_declared_series(self):
        for name, series in (("SignalPage", "signal.rsrp"), ("WifiPage", "wifi.signal"),
                             ("SystemPage", "sys.load"), ("EthernetPage", "eth.rxn")):
            self.assertEqual(only(build_page(name, "arc"), mudi.Trace).k, series, name)

    def test_hero_binds_the_pages_declared_series(self):
        for name, series in (("SignalPage", "signal.rsrp"), ("WifiPage", "wifi.signal"),
                             ("SystemPage", "sys.load"), ("EthernetPage", "eth.rxn")):
            self.assertEqual(only(build_page(name, "hero"), mudi.HeroGraph).k_series, series, name)

    def test_system_and_ethernet_label_their_curve(self):
        self.assertEqual(only(build_page("SystemPage", "hero"), mudi.Gauge).series_label, "LOAD")
        self.assertEqual(only(build_page("EthernetPage", "hero"), mudi.Gauge).series_label, "RX")

    def test_signal_and_wifi_need_no_curve_label(self):
        for name in ("SignalPage", "WifiPage"):
            self.assertIsNone(only(build_page(name, "hero"), mudi.Gauge).series_label, name)

    def test_every_page_and_style_actually_paints(self):
        from PIL import Image, ImageDraw
        for style in ("hero", "arc"):
            for name in METRIC_PAGES:
                p = build_page(name, style)
                p.wire()
                img = Image.new("RGB", (mudi.W, mudi.H), mudi.Theme.BG)
                p.draw(ImageDraw.Draw(img), mudi.Theme)
                self.assertFalse(all_bg(img),
                                 "%s/%s drew nothing but background" % (name, style))


class TestHeroHistoryCap(unittest.TestCase):
    def test_push_keeps_only_the_most_recent_POINTS(self):
        g = mudi.HeroGraph(mudi.MockApp(), value="signal.rsrp", series="signal.rsrp")
        for v in range(mudi.HeroGraph.POINTS * 3): g._push(v)
        self.assertEqual(len(g.hist), mudi.HeroGraph.POINTS)
        self.assertEqual(g.hist[-1], mudi.HeroGraph.POINTS * 3 - 1)   # newest kept, oldest dropped

    def test_push_ignores_non_numeric(self):
        g = mudi.HeroGraph(mudi.MockApp(), value="signal.rsrp", series="signal.rsrp")
        g._push("--"); self.assertEqual(g.hist, [])


class TestHeroSeriesLabel(unittest.TestCase):
    LABEL_BAND = (12, mudi.HeroGraph.TOP + 66, 90, mudi.HeroGraph.TOP + 78)

    def render(self, series_label):
        from PIL import Image, ImageDraw
        g = mudi.HeroGraph(mudi.MockApp(), value="batt.pct", series="sys.load",
                           unit="%  BATTERY", series_label=series_label)
        g.hist = [1.0, 2.0, 1.5, 3.0, 2.5]
        img = Image.new("RGB", (mudi.W, mudi.H), mudi.Theme.BG)
        g.draw(ImageDraw.Draw(img), mudi.Theme)
        return img

    def test_label_changes_the_frame(self):
        self.assertNotEqual(self.render("LOAD").tobytes(), self.render(None).tobytes())

    def test_label_band_is_empty_without_a_label(self):
        band = self.render(None).crop(self.LABEL_BAND)
        self.assertTrue(all_bg(band))

    def test_label_band_is_painted_with_a_label(self):
        band = self.render("LOAD").crop(self.LABEL_BAND)
        self.assertFalse(all_bg(band))

    def test_label_needs_history_to_mean_anything(self):
        from PIL import Image, ImageDraw
        g = mudi.HeroGraph(mudi.MockApp(), value="batt.pct", series="sys.load",
                           unit="%  BATTERY", series_label="LOAD")
        img = Image.new("RGB", (mudi.W, mudi.H), mudi.Theme.BG)
        g.draw(ImageDraw.Draw(img), mudi.Theme)          # hist empty -> must not raise
        self.assertTrue(all_bg(img.crop(self.LABEL_BAND)))


class TestGraphStyleRow(unittest.TestCase):
    def row(self):
        page = mudi.SettingsPage(mudi.MockApp())
        rows = getattr(page, "rows", None) or page.widgets
        found = [r for r in rows
                 if isinstance(r, mudi.StepperRow) and r.skey == "graph_style"]
        self.assertEqual(len(found), 1, "expected exactly one graph_style row")
        return found[0]

    def test_row_offers_every_registered_style(self):
        self.assertEqual(self.row().options, list(mudi.GAUGE_STYLES))

    def test_row_shows_the_style_labels(self):
        r = self.row()
        self.assertEqual([r.fmt(v) for v in r.options], ["Hero", "Arc"])

    def test_row_wraps(self):
        self.assertTrue(self.row().wrap)

    def test_row_is_not_confirm_gated(self):
        self.assertFalse(self.row().confirm)             # cosmetic, instant, reversible


class TestMetricPageRebuild(unittest.TestCase):
    def app(self):
        a = mudi.MockApp()
        a.pages = [mudi.SignalPage(a), mudi.WifiPage(a), mudi.SystemPage(a),
                   mudi.EthernetPage(a), mudi.SettingsPage(a)]
        a.idx = 4
        a.current = a.pages[4]
        return a

    def test_rebuild_swaps_every_metric_page_to_the_new_style(self):
        a = self.app()
        for p in a.pages[:4]:
            self.assertIsInstance(only(p, mudi.Gauge), mudi.HeroGraph)
        a.settings.vals["graph_style"] = "arc"
        a._rebuild_metric_pages()
        for p in a.pages[:4]:
            self.assertIsInstance(only(p, mudi.Gauge), mudi.ArcGauge)

    def test_rebuild_preserves_the_settings_page_instance(self):
        a = self.app()
        settings_page = a.pages[4]
        a.settings.vals["graph_style"] = "arc"
        a._rebuild_metric_pages()
        self.assertIs(a.pages[4], settings_page)         # scroll pos + tapped row must survive
        self.assertIs(a.current, settings_page)

    def test_rebuild_never_leaves_current_dangling(self):
        a = self.app()
        a.idx = 0
        a.current = a.pages[0]
        a.settings.vals["graph_style"] = "arc"
        a._rebuild_metric_pages()
        self.assertIs(a.current, a.pages[0])             # render thread must never see a stale page
        self.assertIsInstance(only(a.current, mudi.Gauge), mudi.ArcGauge)

    def test_rebuild_keeps_page_count_and_order(self):
        a = self.app()
        before = [type(p) for p in a.pages]
        a.settings.vals["graph_style"] = "arc"
        a._rebuild_metric_pages()
        self.assertEqual([type(p) for p in a.pages], before)


class TrackingApp(mudi.MockApp):
    """Counts live (subscribe - unsubscribe) calls per key. MockApp's own subscribe/unsubscribe
       are untracked no-ops, so nothing today would notice a page dropped from self.pages while
       still wired -- this makes that leak visible as a nonzero net()."""
    def __init__(self):
        super().__init__()
        self.live = {}
    def subscribe(self, key, cb):
        self.live[key] = self.live.get(key, 0) + 1
        super().subscribe(key, cb)
    def unsubscribe(self, key, cb):
        self.live[key] = self.live.get(key, 0) - 1
        super().unsubscribe(key, cb)
    def net(self):
        return sum(self.live.values())


class TestSubscriberBalance(unittest.TestCase):
    def app(self):
        a = TrackingApp()
        a.pages = [mudi.SignalPage(a), mudi.WifiPage(a), mudi.SystemPage(a),
                   mudi.EthernetPage(a), mudi.SettingsPage(a)]
        a.idx = 0
        a.current = a.pages[0]
        a.current.wire()                                  # only current is ever wired, mirrors App.show()
        return a

    def test_rebuild_leaves_zero_live_subscriptions_when_a_metricpage_is_current(self):
        # The rebuilt page is legitimately wired afterwards, so net() alone would be nonzero even
        # in the healthy case. Release that final page too: what's left over is exactly whatever
        # the DISCARDED old page failed to unwire before being dropped.
        a = self.app()
        a.settings.vals["graph_style"] = "arc"
        a._rebuild_metric_pages()
        a.current.unwire()
        self.assertEqual(a.net(), 0, a.live)

    def test_full_navigation_cycle_leaves_zero_live_subscriptions(self):
        a = self.app()
        for i in range(1, len(a.pages) + 1):
            a.show(i)                                     # walks every page; wraps to 0 at the end
        a.current.unwire()                                # release the page left wired after the loop
        self.assertEqual(a.net(), 0, a.live)


class TestApplySettingRouting(unittest.TestCase):
    def test_graph_style_triggers_a_rebuild(self):
        class SpyApp(mudi.MockApp):
            apply_setting = mudi.App.apply_setting       # exercise the real router
            def __init__(self):
                super().__init__()
                self.rebuilds = 0
            def _rebuild_metric_pages(self):
                self.rebuilds += 1
        a = SpyApp()
        a.apply_setting("graph_style", "arc")
        self.assertEqual(a.rebuilds, 1)

    def test_other_settings_do_not_rebuild(self):
        class SpyApp(mudi.MockApp):
            apply_setting = mudi.App.apply_setting
            def __init__(self):
                super().__init__()
                self.rebuilds = 0
            def _rebuild_metric_pages(self):
                self.rebuilds += 1
        a = SpyApp()
        a.apply_setting("screen_timeout", "60")
        self.assertEqual(a.rebuilds, 0)


def fake_scroll_page(app, n_rows):
    """A ScrollPage with a known row count, so scroll math doesn't depend on the settings list."""
    class _Page(mudi.ScrollPage):
        def build(self):
            self.add(mudi.Banner(self.app, "Fake"))
            y = 0
            for i in range(n_rows):
                self.add_row(mudi.ActionRow(self.app, "row %d" % i, lambda: None).place(y))
                y += mudi.Row.H
            self.content_h = y
    return _Page(app)


class TestScrollMath(unittest.TestCase):
    def test_short_page_does_not_scroll(self):
        p = fake_scroll_page(mudi.MockApp(), 3)
        self.assertFalse(p.scrollable())
        self.assertEqual(p.max_scroll(), 0)

    def test_long_page_scrolls_by_the_overflow(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        self.assertEqual(p.content_h, 20 * mudi.Row.H)
        self.assertTrue(p.scrollable())
        self.assertEqual(p.max_scroll(), 20 * mudi.Row.H - p.VIEW_H)

    def test_scroll_clamps_at_both_ends(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        p.scroll_to(-500)
        self.assertEqual(p.scroll_y, 0)
        p.scroll_to(99999)
        self.assertEqual(p.scroll_y, p.max_scroll())

    def test_scroll_wakes_the_render_loop_only_on_change(self):
        a = mudi.MockApp()
        p = fake_scroll_page(a, 20)
        a.wake.clear()
        p.scroll_to(0)                                   # already there
        self.assertFalse(a.wake.is_set())
        p.scroll_to(10)
        self.assertTrue(a.wake.is_set())


class TestScrollTouch(unittest.TestCase):
    def test_touch_translates_screen_y_to_content_y(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        p.scroll_to(p.max_scroll())
        hits = []
        for r in p.rows:
            r.act = lambda x, r=r: hits.append(r)
        p.on_touch(20, p.VIEW_TOP + 5)
        expected = [r for r in p.rows if r.in_row(p.max_scroll() + 5)]
        self.assertEqual(hits, expected)
        self.assertEqual(len(hits), 1)

    def test_touch_above_the_viewport_hits_no_row(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        for r in p.rows:
            r.act = lambda x: self.fail("a row acted on a touch in the chrome")
        self.assertFalse(p.on_touch(20, 5))

    def test_unscrolled_touch_hits_the_row_under_the_finger(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        hits = []
        for r in p.rows:
            r.act = lambda x, r=r: hits.append(r)
        p.on_touch(20, p.VIEW_TOP + mudi.Row.H + 2)
        self.assertEqual(hits, [p.rows[1]])


class TestScrollDraw(unittest.TestCase):
    def render(self, page):
        from PIL import Image, ImageDraw
        img = Image.new("RGB", (mudi.W, mudi.H), mudi.Theme.BG)
        page.draw(ImageDraw.Draw(img), mudi.Theme, img)
        return img

    def test_half_scrolled_rows_never_bleed_into_the_chrome(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        p.scroll_to(mudi.Row.H // 2)                     # half a row above the fold
        img = self.render(p)
        gap = img.crop((0, 26, mudi.W, p.VIEW_TOP))      # between banner rule and viewport
        self.assertTrue(all_bg(gap))

    def test_scrollbar_appears_only_when_scrollable(self):
        short = self.render(fake_scroll_page(mudi.MockApp(), 3))
        long_ = self.render(fake_scroll_page(mudi.MockApp(), 20))
        strip = (mudi.W - mudi.ScrollPage.BAR_W, mudi.ScrollPage.VIEW_TOP, mudi.W, mudi.H)
        self.assertTrue(all_bg(short.crop(strip)))
        self.assertFalse(all_bg(long_.crop(strip)))

    def test_scrolling_changes_what_is_drawn(self):
        p = fake_scroll_page(mudi.MockApp(), 20)
        top = self.render(p).tobytes()
        p.scroll_to(p.max_scroll())
        self.assertNotEqual(self.render(p).tobytes(), top)


class TestSettingsPageScrolls(unittest.TestCase):
    def page(self):
        return mudi.SettingsPage(mudi.MockApp())

    def test_settings_is_a_scrollpage(self):
        self.assertIsInstance(self.page(), mudi.ScrollPage)

    def test_rows_start_at_the_content_origin(self):
        self.assertEqual(self.page().rows[0].y, 0)

    def test_content_height_covers_every_row(self):
        p = self.page()
        self.assertEqual(p.content_h, len(p.rows) * mudi.Row.H)

    def test_every_row_is_reachable_by_scrolling(self):
        p = self.page()
        p.scroll_to(p.max_scroll())
        last = p.rows[-1]
        self.assertLessEqual(last.y + mudi.Row.H - p.scroll_y, p.VIEW_H)

    def test_settings_paints_at_every_scroll_extreme(self):
        # Asserting against the whole frame would pass even if no row ever rendered, since the
        # Banner alone paints unconditionally -- crop to the viewport region so this actually
        # verifies rows painted at each scroll extreme.
        from PIL import Image, ImageDraw
        p = self.page()
        for pos in (0, p.max_scroll() // 2, p.max_scroll()):
            p.scroll_to(pos)
            img = Image.new("RGB", (mudi.W, mudi.H), mudi.Theme.BG)
            p.draw(ImageDraw.Draw(img), mudi.Theme, img)
            viewport = img.crop((0, p.VIEW_TOP, mudi.W, mudi.H))
            self.assertFalse(all_bg(viewport),
                             "settings viewport drew nothing but background at scroll %d" % pos)

    def test_last_row_is_actually_painted_at_max_scroll(self):
        """The user-visible property this whole task exists for: "About" (the last row) is
        really painted at max_scroll(), not just reachable by arithmetic."""
        from PIL import Image, ImageDraw
        p = self.page()
        p.scroll_to(p.max_scroll())
        img = Image.new("RGB", (mudi.W, mudi.H), mudi.Theme.BG)
        p.draw(ImageDraw.Draw(img), mudi.Theme, img)
        # exclude the scrollbar's column: it spans nearly the whole viewport height whenever the
        # page is scrollable, so including it would make this pass even if the row itself never
        # painted (verified: dropping the last row from self.rows still left the full-width crop
        # non-background, purely from the scrollbar).
        band = img.crop((0, mudi.H - mudi.Row.H, mudi.W - mudi.ScrollPage.BAR_W, mudi.H))
        self.assertFalse(all_bg(band),
                         "last row's band at the bottom of the viewport is unpainted background")


class TestGesture(unittest.TestCase):
    def test_small_movement_is_a_tap(self):
        g = mudi.Gesture()
        g.down(100, 100, scroll0=0, scrollable=True)
        self.assertIsNone(g.move(102, 104))              # inside TOL
        self.assertEqual(g.up(102, 104), ("tap", (102, 104)))

    def test_vertical_drag_scrolls_and_follows_the_finger(self):
        g = mudi.Gesture()
        g.down(100, 200, scroll0=40, scrollable=True)
        self.assertEqual(g.move(100, 180), 60)           # dragged up 20 -> scroll += 20
        self.assertEqual(g.move(100, 230), 10)           # dragged down 30 past origin
        self.assertEqual(g.up(100, 230), ("scroll", None))

    def test_scroll_latches_and_stays_latched(self):
        g = mudi.Gesture()
        g.down(100, 200, scroll0=0, scrollable=True)
        self.assertEqual(g.move(100, 180), 20)           # latches
        self.assertEqual(g.move(140, 190), 10)           # now-horizontal move keeps scrolling
        self.assertEqual(g.up(140, 190), ("scroll", None))

    def test_vertical_drag_on_an_unscrollable_page_is_still_a_tap(self):
        g = mudi.Gesture()
        g.down(100, 200, scroll0=0, scrollable=False)
        self.assertIsNone(g.move(100, 150))
        self.assertEqual(g.up(100, 150), ("tap", (100, 150)))

    def test_horizontal_swipe_left_goes_to_the_next_page(self):
        g = mudi.Gesture()
        g.down(200, 100, scroll0=0, scrollable=True)
        self.assertIsNone(g.move(140, 105))              # dy inside TOL -> no scroll
        self.assertEqual(g.up(140, 105), ("swipe", 1))

    def test_horizontal_swipe_right_goes_to_the_previous_page(self):
        g = mudi.Gesture()
        g.down(40, 100, scroll0=0, scrollable=True)
        self.assertEqual(g.up(100, 105), ("swipe", -1))

    def test_a_swipe_short_of_the_threshold_is_a_tap(self):
        g = mudi.Gesture()
        g.down(100, 100, scroll0=0, scrollable=False)
        self.assertEqual(g.up(140, 100), ("tap", (140, 100)))   # dx=40 < SWIPE

    def test_mostly_vertical_diagonal_scrolls_not_swipes(self):
        g = mudi.Gesture()
        g.down(100, 200, scroll0=0, scrollable=True)
        self.assertEqual(g.move(160, 130), 70)           # dy=70 > dx=60 -> scroll
        self.assertEqual(g.up(160, 130), ("scroll", None))

    def test_mostly_horizontal_diagonal_swipes_not_scrolls(self):
        g = mudi.Gesture()
        g.down(100, 200, scroll0=0, scrollable=True)
        self.assertIsNone(g.move(180, 170))              # dy=30 < dx=80 -> never latches
        self.assertEqual(g.up(180, 170), ("swipe", -1))  # dx=+80 (rightward) -> previous page

    def test_scroll_and_swipe_are_mutually_exclusive(self):
        cases = ((60, 70, "scroll"), (80, 30, "swipe"), (0, 60, "scroll"), (60, 0, "swipe"))
        for dx, dy, expected in cases:
            g = mudi.Gesture()
            g.down(100, 150, scroll0=0, scrollable=True)
            g.move(100 + dx, 150 + dy)
            kind, _ = g.up(100 + dx, 150 + dy)
            self.assertEqual(kind, expected, "dx=%d dy=%d" % (dx, dy))
            if kind == "scroll":
                self.assertGreater(abs(dy), abs(dx))
            if kind == "swipe":
                self.assertGreater(abs(dx), abs(dy))

    def test_a_latched_scroll_suppresses_a_page_swipe(self):
        """The latch's whole reason for existing: once a drag latches as a scroll, a later
           decisively-horizontal move must NOT be reclassified as a swipe at up()."""
        g = mudi.Gesture()
        g.down(100, 200, scroll0=0, scrollable=True)
        self.assertEqual(g.move(100, 180), 20)            # dy=-20 latches (|dy|>TOL, |dy|>|dx|)
        # up() here is decisively horizontal on its own (dx=+80 > SWIPE=50, |dx|>|dy|) — only the
        # latch stops this from being read as a swipe.
        self.assertEqual(g.up(180, 190), ("scroll", None))

    def test_down_resets_state_between_gestures(self):
        g = mudi.Gesture()
        g.down(100, 200, scroll0=0, scrollable=True)
        g.move(100, 150)
        self.assertEqual(g.up(100, 150), ("scroll", None))
        g.down(200, 100, scroll0=0, scrollable=True)      # fresh gesture, new origin
        # dx = 140-200 = -60 (past SWIPE) only if x0 was actually reset to 200; a stale x0=100
        # would give dx=+40 (below SWIPE) and misclassify this as a tap.
        self.assertEqual(g.up(140, 105), ("swipe", 1))


class TestMockPreview(unittest.TestCase):
    def test_mock_writes_a_png_per_page_and_style(self):
        # Hermetic: a fresh TemporaryDirectory means a stale /tmp/mudi_*.png from an earlier run
        # can't make this pass vacuously. stdout is suppressed so the suite's output stays clean
        # of _mock's "wrote ..." lines.
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()):
            for style in ("hero", "arc"):
                for which in ("signal", "wifi", "system", "eth", "settings"):
                    mudi._mock(which, style, outdir=d)
                    path = os.path.join(d, "mudi_%s_%s.png" % (which, style))
                    self.assertTrue(os.path.exists(path), path)

    def test_history_seeding_uses_the_declared_series_not_the_headline_value(self):
        # SystemPage headlines batt.pct (~100) but graphs sys.load (~1.39) -- seeding from the
        # headline would leave hist clustered near 100 under a "LOAD" label. Seeding from the
        # declared series (HeroGraph.k_series) must put hist near sys.load's own magnitude.
        with tempfile.TemporaryDirectory() as d, contextlib.redirect_stdout(io.StringIO()):
            page = mudi._mock("system", "hero", outdir=d)
        gauge = only(page, mudi.Gauge)
        # wire()'s replay alone puts ONE real sys.load sample into hist (MockApp.subscribe calls
        # back immediately) -- that single point would satisfy the magnitude checks below even
        # with the seeding line disabled, so pin the length too: only the seeding loop fills
        # hist to the widget's POINTS cap.
        self.assertEqual(len(gauge.hist), mudi.HeroGraph.POINTS, gauge.hist)
        batt = mudi.MOCK_DATA["batt.pct"]                 # headline (~100) -- must NOT be near this
        load = mudi.MOCK_DATA["sys.load"]                 # declared series (~1.39) -- must be near this
        self.assertTrue(all(abs(v - batt) > 10 for v in gauge.hist),
                        "hist looks seeded from the headline (batt.pct), not sys.load: %r" % gauge.hist)
        self.assertTrue(all(abs(v - load) < 1 for v in gauge.hist),
                        "hist not clustered around sys.load: %r" % gauge.hist)

    def test_history_seeding_finds_any_widget_with_a_hist(self):
        a = mudi.MockApp()
        a.settings.vals["graph_style"] = "arc"
        page = mudi.SystemPage(a)
        page.wire()
        self.assertTrue([w for w in page.widgets if hasattr(w, "hist")],
                        "seeding relies on duck-typing, not an isinstance list")


class TestScreenTimeoutOptions(unittest.TestCase):
    """The stepper's options and labels come from one dict, and the shipped defaults have to name
       a value that's actually in it -- otherwise StepperRow.index() silently falls back to the
       first option and the panel shows a timeout the box isn't using."""

    def test_every_option_has_a_label(self):
        # fmt falls back to the raw value, so a missing label renders as "600" instead of "10m".
        for v, label in mudi.SettingsPage.TIMEOUTS.items():
            self.assertTrue(label and not label.isdigit(), "unlabelled timeout option: %r" % v)

    def test_default_is_a_selectable_option(self):
        self.assertIn(mudi.Settings.DEFAULTS["screen_timeout"], mudi.SettingsPage.TIMEOUTS)

    def test_shipped_uci_default_matches_code_default(self):
        cfg = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                           "src", "lcd", "mudi.config")
        with open(cfg) as fh:
            shipped = re.search(r"option screen_timeout '(\d+)'", fh.read()).group(1)
        self.assertEqual(shipped, mudi.Settings.DEFAULTS["screen_timeout"])


class TestStayAwakeCharging(unittest.TestCase):
    """stay_awake_charging defaults to 1 and is re-read on SIGHUP like the other
    LCD settings. The web tab now exposes the toggle; the default must not move."""

    def test_code_and_shipped_defaults_stay_on(self):
        self.assertEqual(mudi.Settings.DEFAULTS["stay_awake_charging"], "1")
        cfg = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                           "src", "lcd", "mudi.config")
        with open(cfg) as fh:
            shipped = re.search(r"option stay_awake_charging '(\d+)'", fh.read()).group(1)
        self.assertEqual(shipped, "1")

    def test_reload_rereads_stay_awake_charging(self):
        a = mudi.MockApp()
        a.blanked = False
        a._set_brightness = lambda v: None
        a._brightness = lambda: 90
        def fake_load():
            a.settings.vals["stay_awake_charging"] = "0"
        a.settings.load = fake_load
        mudi.App._reload_settings(a)
        self.assertEqual(a.settings.get("stay_awake_charging"), "0")

    def test_none_is_last_and_disables_blanking(self):
        # "0" must stay in the list ("None") and must mean never-blank, not blank-immediately.
        self.assertEqual(list(mudi.SettingsPage.TIMEOUTS)[-1], "0")
        a = mudi.MockApp()
        a.settings.vals["screen_timeout"] = "0"
        a.last_touch = time.monotonic() - 86400
        self.assertFalse(a._idle_expired())


class TestIdleBlankSurvivesClockStep(unittest.TestCase):
    """The Mudi has no usable RTC: it boots with a stale wall clock, then NTP steps it forward
       by hours (measured on the box: +34,900s, landing seconds after MudiUI starts). An idle
       timer measured on time.time() reads that step as a huge idle period and blanks the panel
       instantly at every boot. Durations must use the monotonic clock."""

    def app(self, timeout="300"):
        a = mudi.MockApp()
        a.settings.vals["screen_timeout"] = timeout
        return a

    def test_a_fresh_touch_does_not_expire(self):
        a = self.app()
        a.last_touch = time.monotonic()
        self.assertFalse(a._idle_expired())

    def test_expires_once_past_the_configured_timeout(self):
        a = self.app()
        a.last_touch = time.monotonic() - 301
        self.assertTrue(a._idle_expired())

    def test_does_not_expire_just_under_the_timeout(self):
        a = self.app()
        a.last_touch = time.monotonic() - 299
        self.assertFalse(a._idle_expired())

    def test_timeout_of_zero_never_expires(self):
        a = self.app("0")
        a.last_touch = time.monotonic() - 99999
        self.assertFalse(a._idle_expired())

    def test_an_open_modal_never_expires(self):
        a = self.app()
        a.last_touch = time.monotonic() - 9999
        a.modal = object()
        self.assertFalse(a._idle_expired())

    def test_a_wall_clock_step_does_not_blank_the_panel(self):
        # the actual boot bug: NTP steps the wall clock forward ~9.7h just after last_touch
        a = self.app()
        a.last_touch = time.monotonic()
        real = time.time
        try:
            time.time = lambda: real() + 34900
            self.assertFalse(a._idle_expired(),
                             "a wall-clock step must not expire the idle timer")
        finally:
            time.time = real


class TestCellularSampleMapping(unittest.TestCase):
    """CellularSource maps a collectd sample dict onto its bus keys — the exact
    values the widgets used to get from cellular.network info + AT+QSPN."""

    def collect(self, sample):
        src = mudi.CellularSource()
        seen = {}
        # Register callbacks directly (do NOT subscribe(), which would start the
        # socket thread); we drive _emit_sample() by hand.
        for k in src.provides:
            src._subs[k] = [(lambda kk: (lambda v: seen.__setitem__(kk, v)))(k)]
        src._emit_sample(sample)
        return seen

    SAMPLE = {
        "id": "187461035", "band": 71, "mode": "NR5G-SA FDD",
        "rsrp": -101, "rsrq": -14, "sinr": 4, "rsrp_level": 3,
        "dl_bandwidth": "15MHz", "tx_channel": 127490,
        "carrier": "T-Mobile", "slot": 1,
    }

    def test_maps_signal_and_cell_fields(self):
        s = self.collect(self.SAMPLE)
        self.assertEqual(s["signal.rsrp"], -101)
        self.assertEqual(s["signal.rsrq"], "-14 dB")
        self.assertEqual(s["signal.sinr"], "4 dB")
        self.assertEqual(s["signal.level"], 3)
        self.assertEqual(s["cell.id"], "187461035")
        self.assertEqual(s["cell.band"], "n71")
        self.assertEqual(s["cell.freq"], "%d MHz" % round(127490 * 5 / 1000.0))
        self.assertEqual(s["cell.bw"], "15 MHz")
        self.assertEqual(s["net.mode"], "NR5G-SA")
        self.assertEqual(s["sim.carrier"], "T-Mobile")
        self.assertEqual(s["sim.slot"], "1")

    def test_null_metrics_do_not_crash_and_show_dashes(self):
        s = self.collect({"slot": 1, "id": None, "band": None, "mode": None,
                          "rsrp": None, "rsrq": None, "sinr": None,
                          "rsrp_level": None, "dl_bandwidth": None,
                          "tx_channel": None, "carrier": ""})
        self.assertEqual(s["cell.band"], "—")
        self.assertEqual(s["cell.freq"], "—")
        self.assertEqual(s["cell.bw"], "—")
        self.assertEqual(s["net.mode"], "—")
        self.assertEqual(s["signal.level"], 0)
        self.assertNotIn("sim.carrier", s)          # empty carrier is not emitted
        self.assertNotIn("signal.rsrp", s)          # null rsrp is not emitted


class TestSighupReload(unittest.TestCase):
    """A web-side uci change reaches the running renderer via SIGHUP: re-read
    settings, re-apply brightness live (unless the panel is blanked)."""

    def _app(self):
        a = mudi.MockApp()
        applied = []
        a.blanked = False
        a._set_brightness = lambda v: applied.append(int(v))
        a._brightness = lambda: int(a.settings.get("brightness"))
        # simulate the web having written a new value into uci
        def fake_load():
            a.settings.vals["brightness"] = "77"
        a.settings.load = fake_load
        return a, applied

    def test_reload_rereads_uci_and_applies_brightness(self):
        a, applied = self._app()
        mudi.App._reload_settings(a)
        self.assertEqual(a.settings.get("brightness"), "77")
        self.assertEqual(applied[-1], 77)

    def test_reload_does_not_touch_backlight_while_blanked(self):
        a, applied = self._app()
        a.blanked = True
        mudi.App._reload_settings(a)
        self.assertEqual(a.settings.get("brightness"), "77")   # still re-read
        self.assertEqual(applied, [])                          # but not applied


class TestLcdPages(unittest.TestCase):
    def test_only_cellular_status_page_is_mounted(self):
        pages = mudi.lcd_pages(mudi.MockApp())
        self.assertEqual(len(pages), 1, "front panel should mount exactly one page")
        self.assertIsInstance(pages[0], mudi.SignalPage, "the sole page is the cellular status page")


_RUN_SIGNALS = (signal.SIGINT, signal.SIGTERM, signal.SIGUSR1, signal.SIGHUP)


def _drive_run(app, secs):
    """Run the real run() loop off-device: no framebuffer, no uci, no gl_screen.
    run() installs process-wide signal handlers, so put the test runner's back."""
    saved = {s: signal.getsignal(s) for s in _RUN_SIGNALS}
    mudi.open = lambda *a, **k: io.BytesIO()
    real_run = mudi.subprocess.run
    mudi.subprocess.run = lambda *a, **k: None
    try:
        app.run([], duration=secs)
    finally:
        del mudi.open
        mudi.subprocess.run = real_run
        for s, h in saved.items():
            signal.signal(s, h)


class TestStartupHup(unittest.TestCase):
    """set_lcd sends SIGHUP on every LCD tab change. A renderer that is still
    starting must survive it and must not miss the change."""

    def test_hup_handler_is_in_place_before_the_panel_is_taken(self):
        app = mudi.MockApp()
        seen = []
        app._take_panel = lambda: seen.append(signal.getsignal(signal.SIGHUP))
        for name in ("_set_brightness", "_touch", "show"):
            setattr(app, name, lambda *a, **k: None)
        app.blanked = True                       # no pages to draw: keep the loop idle
        _drive_run(app, 0.1)
        self.assertEqual(len(seen), 1)
        self.assertTrue(callable(seen[0]), "SIGHUP must have run()'s handler before _take_panel")

    def test_settings_are_reread_after_the_handler_is_installed(self):
        app = mudi.MockApp()
        order = []
        real_load = app.settings.load
        def load():
            order.append(("load", callable(signal.getsignal(signal.SIGHUP))))
            real_load()
        app.settings.load = load
        app._take_panel = lambda: order.append(("panel", None))
        for name in ("_set_brightness", "_touch", "show"):
            setattr(app, name, lambda *a, **k: None)
        app.blanked = True                       # no pages to draw: keep the loop idle
        _drive_run(app, 0.1)
        self.assertEqual(order[:2], [("load", True), ("panel", None)])

    def test_main_ignores_hup_before_the_slow_imports(self):
        src = open(mudi.__file__, encoding="utf-8").read()
        head = src[:src.index("import numpy as np")]
        guard = head[head.index('if __name__ == "__main__":'):]
        self.assertIn("signal.signal(signal.SIGHUP, signal.SIG_IGN)", guard)

    def test_importing_the_module_leaves_hup_alone(self):
        # The guard only applies when mudi.py runs as the service, not on import.
        out = subprocess.run(
            [sys.executable, "-c",
             "import signal, sys; sys.path.insert(0, %r); import mudi; "
             "print(signal.getsignal(signal.SIGHUP) is signal.SIG_DFL)"
             % os.path.dirname(mudi.__file__)],
            capture_output=True, text=True, timeout=60)
        self.assertEqual(out.stdout.strip().splitlines()[-1:], ["True"], out.stderr)


class TestIdleWait(unittest.TestCase):
    """Blanked / paused must not spin: a wake that lands while nothing is drawn
    has to be consumed, or every later wait returns at once (forum topic 70147)."""

    def test_idle_wait_consumes_a_pending_wake(self):
        app = mudi.MockApp()
        app.wake.set()
        app._idle_wait(0.3)
        self.assertFalse(app.wake.is_set())

    def test_second_idle_wait_really_sleeps(self):
        app = mudi.MockApp()
        app.invalidate()                         # e.g. a data push while blanked
        app._idle_wait(0.3)
        t = time.monotonic(); app._idle_wait(0.3)
        self.assertGreaterEqual(time.monotonic() - t, 0.25)

    def test_idle_wait_returns_early_on_a_real_wake(self):
        app = mudi.MockApp()
        threading.Timer(0.05, app.wake.set).start()
        t = time.monotonic(); app._idle_wait(2.0)
        self.assertLess(time.monotonic() - t, 1.0)

    def _spin_count(self, flag, secs=1.0):
        """Drive the real run() loop with the panel blanked or paused and one
        pending wake, and count how often it waits. No framebuffer, no
        gl_screen, no touch thread: those are patched out."""
        class CountingEvent(threading.Event):
            calls = 0
            def wait(self, timeout=None):
                CountingEvent.calls += 1
                return super().wait(timeout)
        app = mudi.MockApp()
        app.wake = CountingEvent()
        for name in ("_take_panel", "_set_brightness", "_touch", "show"):
            setattr(app, name, lambda *a, **k: None)
        setattr(app, flag, True)
        app.wake.set()                           # a data push that landed while idle
        _drive_run(app, secs)
        return CountingEvent.calls

    def test_blanked_loop_does_not_spin(self):
        # 0.3 s waits for 1 s is about 4 calls; the old loop made millions
        self.assertLess(self._spin_count("blanked"), 20)

    def test_paused_loop_does_not_spin(self):
        self.assertLess(self._spin_count("paused"), 20)

    def test_run_loop_uses_it_for_both_idle_branches(self):
        src = open(mudi.__file__, encoding="utf-8").read()
        loop = src[src.index("while not self.stop.is_set():"):src.index('print("gl_screen restored")')]
        for flag, timeout in (("paused", "0.2"), ("blanked", "0.3")):
            branch = loop[loop.index("if self.%s:" % flag):][:200]
            self.assertIn("self._idle_wait(%s); first = True" % timeout, branch)
            self.assertNotIn("self.wake.wait(%s)" % timeout, branch)


class TestDataSourceLifecycle(unittest.TestCase):
    """A rapid unsubscribe -> subscribe bounce (1 -> 0 -> 1) must not clear the
    previous thread's stop Event before that thread wakes up to observe it."""

    def test_rapid_bounce_stops_old_polling_thread(self):
        entered = threading.Event()
        release = threading.Event()

        class BlockingSource(mudi.DataSource):
            provides = ("test.val",)
            cadence = 0.05
            name = "blocking"
            def poll(self):
                entered.set()
                release.wait(2.0)

        src = BlockingSource()
        cb1 = lambda v: None
        cb2 = lambda v: None
        src.subscribe("test.val", cb1)
        t1 = src._thread
        self.assertTrue(entered.wait(2.0), "first thread never entered poll()")

        # Bounce 1 -> 0 -> 1 while t1 is blocked inside poll(). With a shared
        # _stop Event, the second subscribe cleared _stop before t1 checked it.
        src.unsubscribe("test.val", cb1)
        src.subscribe("test.val", cb2)
        t2 = src._thread
        self.assertIsNot(t1, t2)

        release.set()
        t1.join(timeout=2.0)
        try:
            self.assertFalse(t1.is_alive(), "old DataSource thread leaked across rapid bounce")
            self.assertTrue(t2.is_alive(), "new DataSource thread should remain active")
            self.assertIs(src._thread, t2, "retired wake must not replace the live worker")
        finally:
            src.unsubscribe("test.val", cb2)
            t2.join(timeout=2.0)
        self.assertFalse(t2.is_alive(), "new DataSource thread did not stop on unsubscribe")

    def test_stale_thread_emit_cannot_overwrite_new_generation(self):
        old_entered = threading.Event()
        old_release = threading.Event()
        new_emitted = threading.Event()
        call_num = [0]

        class RacingSource(mudi.DataSource):
            provides = ("test.val",)
            cadence = 0.05
            name = "racing"
            def poll(self):
                call_num[0] += 1
                if call_num[0] == 1:
                    old_entered.set()
                    old_release.wait(2.0)
                    self._emit("test.val", 1)            # stale value from superseded thread
                else:
                    self._emit("test.val", 2)            # fresh value from new thread
                    new_emitted.set()

        src = RacingSource()
        seen1, seen2 = [], []
        src.subscribe("test.val", seen1.append)
        t1 = src._thread
        self.assertTrue(old_entered.wait(2.0))

        src.unsubscribe("test.val", seen1.append)
        src.subscribe("test.val", seen2.append)
        t2 = src._thread
        self.assertTrue(new_emitted.wait(2.0))

        old_release.set()
        t1.join(timeout=2.0)
        try:
            self.assertFalse(t1.is_alive())
            self.assertEqual(seen2, [2], "stale thread must not deliver old value to new subscriber")
            self.assertEqual(src._last.get("test.val"), 2)
        finally:
            src.unsubscribe("test.val", seen2.append)
            t2.join(timeout=2.0)

    def test_stale_widget_callback_after_unwire_is_ignored(self):
        # Exact repro of a stale callback captured before unwire() resuming
        # after the same page/widget has been re-wired and updated with fresh data.
        a = mudi.App([])
        p = mudi.SignalPage(a)
        gauge = only(p, mudi.Gauge)
        captured = []
        orig_sub = a.subscribe
        def spy_sub(key, cb):
            if key == "signal.rsrp":
                captured.append(cb)
            orig_sub(key, cb)
        a.subscribe = spy_sub

        p.wire()
        old_cbs = list(captured)
        captured.clear()
        p.unwire()
        p.wire()
        new_cbs = list(captured)

        for cb in new_cbs:
            cb(-80)
        self.assertEqual(gauge.value, -80)
        self.assertEqual(gauge.hist[-1], -80)
        for cb in old_cbs:                               # stale callbacks from wire #1
            cb(-110)
        self.assertEqual(gauge.value, -80, "stale callback after unwire must not overwrite widget")
        self.assertEqual(gauge.hist[-1], -80, "stale callback after unwire must not pollute history")
        p.unwire()

    def test_delayed_subscribe_replay_cannot_overwrite_newer_emit(self):
        # Prime a cached value (-110), start subscribe() so it snapshots -110,
        # let a live _emit(-80) run before replay enters _deliver, and assert
        # the delayed replay of -110 is suppressed instead of overwriting -80.
        pause_replay = threading.Event()
        resume_replay = threading.Event()
        sub_tid = [None]

        class GatedDeliver:
            def __init__(self):
                self._l = threading.Lock()
            def __enter__(self):
                if threading.get_ident() == sub_tid[0]:
                    pause_replay.set()
                    resume_replay.wait(2.0)
                self._l.acquire()
            def __exit__(self, *a):
                self._l.release()

        class PassiveSource(mudi.DataSource):
            provides = ("test.val",)
            cadence = 0.2
            name = "passive"
            def _wake(self, stop_evt=None): pass         # keep test deterministic
            def poll(self): pass

        src = PassiveSource()
        src._deliver = GatedDeliver()
        src._emit("test.val", -110)

        seen = []
        def do_sub():
            sub_tid[0] = threading.get_ident()
            src.subscribe("test.val", seen.append)

        t = threading.Thread(target=do_sub)
        t.start()
        self.assertTrue(pause_replay.wait(2.0))
        src._emit("test.val", -80)                       # fresher value delivered while replay paused
        resume_replay.set()
        t.join(timeout=2.0)
        self.assertEqual(seen, [-80], "delayed subscribe replay must not overwrite fresher emit")

    def test_cellular_source_survives_socket_creation_oserror(self):
        d = tempfile.mkdtemp(prefix="mm-emfile-", dir="/tmp")
        sock_path = os.path.join(d, "c.sock")
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        srv.listen(4)
        srv.settimeout(4.0)
        real_socket = mudi.socket.socket
        attempts = [0]
        def flaky_socket(*a, **k):
            attempts[0] += 1
            if attempts[0] == 1:
                raise OSError(24, "Too many open files")
            return real_socket(*a, **k)

        src = mudi.CellularSource(sock=sock_path)
        conn = None
        cb = lambda v: None
        try:
            mudi.socket.socket = flaky_socket
            src.subscribe("signal.rsrp", cb)
            t = src._thread
            conn = srv.accept()[0]                       # proves thread survived EMFILE and retried
            self.assertTrue(t.is_alive())
            self.assertGreaterEqual(attempts[0], 2)
            src.unsubscribe("signal.rsrp", cb)
            t.join(timeout=2.5)
            self.assertFalse(t.is_alive())
        finally:
            mudi.socket.socket = real_socket
            if conn is not None:
                try: conn.close()
                except OSError: pass
            try: srv.close()
            except OSError: pass
            try: os.unlink(sock_path)
            except OSError: pass
            try: os.rmdir(d)
            except OSError: pass

    def test_cellular_source_rapid_bounce_closes_old_sockets_and_threads(self):
        # Keep the Unix socket path short for macOS/Linux sun_path limits.
        d = tempfile.mkdtemp(prefix="mm-sock-", dir="/tmp")
        sock_path = os.path.join(d, "c.sock")
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(sock_path)
        srv.listen(8)
        srv.settimeout(2.0)
        conns = []
        threads = []
        src = mudi.CellularSource(sock=sock_path)
        try:
            cb = lambda v: None
            src.subscribe("signal.rsrp", cb)
            conns.append(srv.accept()[0])
            threads.append(src._thread)

            # Rapidly bounce 1 -> 0 -> 1 three times while each previous thread
            # is blocked in s.recv(4096) with its 1s timeout.
            for _ in range(3):
                src.unsubscribe("signal.rsrp", cb)
                src.subscribe("signal.rsrp", cb)
                conns.append(srv.accept()[0])
                threads.append(src._thread)

            # Every superseded thread must exit and close its AF_UNIX socket.
            for old_t, old_c in zip(threads[:-1], conns[:-1]):
                old_t.join(timeout=2.5)
                self.assertFalse(old_t.is_alive(), "old CellularSource thread leaked")
                old_c.settimeout(1.0)
                self.assertEqual(old_c.recv(1), b"", "old CellularSource socket was not closed")

            # Tear down the active subscriber too.
            src.unsubscribe("signal.rsrp", cb)
            threads[-1].join(timeout=2.5)
            self.assertFalse(threads[-1].is_alive(), "final CellularSource thread did not stop")
            conns[-1].settimeout(1.0)
            self.assertEqual(conns[-1].recv(1), b"", "final CellularSource socket was not closed")
        finally:
            for c in conns:
                try: c.close()
                except OSError: pass
            try: srv.close()
            except OSError: pass
            try: os.unlink(sock_path)
            except OSError: pass
            try: os.rmdir(d)
            except OSError: pass


class TestShowSamePageNoOp(unittest.TestCase):
    """App.show(i) must be a no-op when the wrapped target index is already mounted,
    so swiping on a single-page UI does not churn unwire()/wire() or restart sources."""

    def _spy_page(self, app):
        class SpyPage(mudi.Page):
            def __init__(self, app):
                super().__init__(app)
                self.wires = 0
                self.unwires = 0
            def wire(self):
                self.wires += 1
            def unwire(self):
                self.unwires += 1
        return SpyPage(app)

    def test_single_page_swipe_is_a_noop(self):
        a = mudi.MockApp()
        p = self._spy_page(a)
        a.pages = [p]
        a.show(0)
        self.assertEqual((p.wires, p.unwires), (1, 0))
        a.wake.clear()

        a.show(a.idx + 1)
        a.show(a.idx - 1)
        self.assertEqual((p.wires, p.unwires), (1, 0))
        self.assertFalse(a.wake.is_set())

    def test_multipage_same_index_is_a_noop_and_other_index_switches(self):
        a = mudi.MockApp()
        p0, p1 = self._spy_page(a), self._spy_page(a)
        a.pages = [p0, p1]
        a.show(0)
        self.assertEqual((p0.wires, p0.unwires, p1.wires, p1.unwires), (1, 0, 0, 0))

        a.show(0)
        a.show(2)                                        # wraps to 0
        self.assertEqual((p0.wires, p0.unwires, p1.wires, p1.unwires), (1, 0, 0, 0))

        a.show(1)
        self.assertEqual((p0.wires, p0.unwires, p1.wires, p1.unwires), (1, 1, 1, 0))
        a.show(1)
        self.assertEqual((p0.wires, p0.unwires, p1.wires, p1.unwires), (1, 1, 1, 0))

    def test_single_page_swipe_does_not_restart_datasource(self):
        class QuietSource(mudi.DataSource):
            provides = ("signal.rsrp",)
            cadence = 0.2
            name = "quiet"
            def __init__(self):
                super().__init__()
                self.wakes = 0
            def _wake(self, *a, **k):
                self.wakes += 1
                super()._wake(*a, **k)
            def poll(self):
                pass

        src = QuietSource()
        a = mudi.App([src])
        a.pages = [mudi.SignalPage(a)]
        a.show(0)
        t0 = src._thread
        try:
            for delta in (1, -1, 1, -1):
                a.show(a.idx + delta)
            self.assertEqual(src.wakes, 1)
            self.assertIs(src._thread, t0)
        finally:
            a.current.unwire()
            t0.join(timeout=2.0)

    def test_concurrent_show_calls_never_leak_subscriptions(self):
        entered = threading.Event()
        release = threading.Event()

        class SlowWakeSource(mudi.DataSource):
            cadence = 0.2
            def __init__(self, name, provides, pause=False):
                super().__init__()
                self.name = name
                self.provides = provides
                self._pause = pause
            def _wake(self, stop_evt=None):
                if self._pause:
                    entered.set()
                    release.wait(2.0)
                super()._wake(stop_evt)
            def poll(self):
                pass

        cell = SlowWakeSource("cell", ("signal.rsrp", "signal.rsrq", "signal.sinr",
                                       "signal.level", "cell.id", "cell.band",
                                       "cell.freq", "cell.bw", "net.mode",
                                       "sim.carrier", "sim.slot"))
        wifi = SlowWakeSource("wifi", ("wifi.signal", "wifi.level", "wifi.ssid",
                                       "wifi.band", "wifi.rate", "wifi.chan",
                                       "wifi.freq", "wifi.width", "wifi.ap",
                                       "wifi.clients", "wifi.mode"), pause=True)
        sys_src = SlowWakeSource("sys", ("batt.pct", "batt.level", "batt.state",
                                         "batt.temp", "sys.cputemp", "sys.load",
                                         "sys.ram", "sys.free", "sys.uptime"))
        a = mudi.App([cell, wifi, sys_src])
        a.pages = [mudi.SignalPage(a), mudi.WifiPage(a), mudi.SystemPage(a)]
        a.show(0)

        t1 = threading.Thread(target=a.show, args=(1,))
        t2 = threading.Thread(target=a.show, args=(2,))
        t1.start()
        self.assertTrue(entered.wait(2.0))
        t2.start()
        time.sleep(0.05)
        release.set()
        t1.join(timeout=2.0)
        t2.join(timeout=2.0)

        a.current.unwire()
        for src in (cell, wifi, sys_src):
            self.assertEqual(src._count, 0, "%s leaked %d subscriptions" % (src.name, src._count))
            if src._thread is not None:
                src._thread.join(timeout=2.0)
                self.assertFalse(src._thread.is_alive(), "%s worker still alive" % src.name)


if __name__ == "__main__":
    unittest.main()
