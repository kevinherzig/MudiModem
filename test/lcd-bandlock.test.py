#!/usr/bin/env python3
"""Region-safe LCD band lock. Stubs PIL so this runs without the panel fonts.

Never calls a live modem: _apply_modem is fed lists directly, and the one
subprocess test runs `mudimodem-revert bands` in DRY mode against a fixture.
"""
import os
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, "..", "src", "lcd", "mudi.py")
REVERT = os.path.join(HERE, "..", "src", "sbin", "mudimodem-revert")


def _install_import_stubs():
    pil = types.ModuleType("PIL")
    pil.Image = types.ModuleType("PIL.Image")
    pil.ImageDraw = types.ModuleType("PIL.ImageDraw")
    font = types.ModuleType("PIL.ImageFont")
    font.truetype = lambda *a, **k: object()
    pil.ImageFont = font
    sys.modules["PIL"] = pil
    sys.modules["PIL.Image"] = pil.Image
    sys.modules["PIL.ImageDraw"] = pil.ImageDraw
    sys.modules["PIL.ImageFont"] = font
    if "numpy" not in sys.modules:
        try:
            import numpy  # noqa: F401
        except ImportError:
            sys.modules["numpy"] = types.ModuleType("numpy")


_install_import_stubs()
sys.path.insert(0, os.path.dirname(SRC))
import mudi  # noqa: E402


EU = {
    "SA": "1:3:5:7:8:20:26:28:38:40:41:75:77:78",
    "NSA": "1:3:5:7:8:20:26:28:38:40:41:75:77:78",
    "LTE": "1:3:5:7:8:20:28:32:38:40:41:42:43",
    "SOURCE": "live",
    "NAME": "RG650V-EU",
}
NA = {
    "SA": "2:5:7:12:13:14:25:26:29:30:38:41:48:66:70:71:77:78",
    "NSA": "2:5:7:12:14:25:26:30:38:41:48:66:71:77:78",
    "LTE": "2:4:5:7:12:13:14:17:25:26:29:30:38:41:42:43:48:66:71",
    "SOURCE": "live",
    "NAME": "RG650V-NA",
}


class ColonHas(unittest.TestCase):
    def test_exact_entry_only(self):
        self.assertTrue(mudi._colon_has("2:71:78", "71"))
        self.assertFalse(mudi._colon_has("7:12", "71"))
        self.assertFalse(mudi._colon_has("711", "71"))
        self.assertFalse(mudi._colon_has("1:3:20", "71"))
        self.assertFalse(mudi._colon_has("", "71"))
        self.assertFalse(mudi._colon_has(None, "71"))


class ApplyModem(unittest.TestCase):
    def setUp(self):
        self.app = mudi.App([])
        self.calls = []
        self.app._active_slot = lambda: 1
        self._orig_at = mudi._at
        mudi._at = lambda cmd, sub, timeout=5: self.calls.append((cmd, sub))

    def tearDown(self):
        mudi._at = self._orig_at

    def test_eu_refuses_n71_and_clears_the_setting(self):
        self.app._band_lists = lambda: dict(EU)
        self.app.settings.vals["band_lock"] = "1"
        self.app._apply_modem("band_lock", "1")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.app.settings.get("band_lock"), "0")

    def test_na_lock_writes_n71_on_sa_and_nsa(self):
        self.app._band_lists = lambda: dict(NA)
        self.app._apply_modem("band_lock", "1")
        self.assertEqual(self.calls, [
            ('AT+QNWPREFCFG="nr5g_band",71', 1),
            ('AT+QNWPREFCFG="nsa_nr5g_band",71', 1),
        ])

    def test_sa_only_when_nsa_lacks_71(self):
        lists = dict(NA, NSA="2:5:7:12:14:25:26:30:38:41:48:66:77:78")
        self.app._band_lists = lambda: lists
        self.app._apply_modem("band_lock", "1")
        self.assertEqual(self.calls, [('AT+QNWPREFCFG="nr5g_band",71', 1)])

    def test_unlock_restores_the_eu_set_not_the_na_list(self):
        self.app._band_lists = lambda: dict(EU)
        self.app._apply_modem("band_lock", "0")
        self.assertEqual(self.calls, [
            ('AT+QNWPREFCFG="nr5g_band",%s' % EU["SA"], 1),
            ('AT+QNWPREFCFG="nsa_nr5g_band",%s' % EU["NSA"], 1),
        ])
        joined = " ".join(c[0] for c in self.calls)
        self.assertNotIn("12:13:14", joined)
        self.assertNotIn(",71", joined)

    def test_unknown_set_writes_nothing(self):
        self.app._band_lists = lambda: None
        self.app.settings.vals["band_lock"] = "1"
        self.app._apply_modem("band_lock", "1")
        self.assertEqual(self.calls, [])
        self.assertEqual(self.app.settings.get("band_lock"), "0")


class BandListsSubprocess(unittest.TestCase):
    def test_parses_dry_bands_from_the_revert_script(self):
        # DRY + a fixture: the script must not call ubus or send AT.
        info = tempfile.NamedTemporaryFile("w", delete=False)
        cache = tempfile.NamedTemporaryFile("w", delete=False)
        log = tempfile.NamedTemporaryFile("w", delete=False)
        info.write(
            '{"name":"RG650V-EU","band":{"LTE":[1,3,5,7,8,20,28,32,38,40,41,42,43],'
            '"NR-NSA":[1,3,5,7,8,20,26,28,38,40,41,75,77,78],'
            '"NR-SA":[1,3,5,7,8,20,26,28,38,40,41,75,77,78]}}'
        )
        info.close(); cache.close(); log.close()
        old = {k: os.environ.get(k) for k in (
            "MUDIMODEM_REVERT", "MUDIMODEM_DRY", "MUDIMODEM_INFO_JSON",
            "MUDIMODEM_BANDCACHE", "MUDIMODEM_LOG", "MUDIMODEM_MODEL")}
        os.environ["MUDIMODEM_REVERT"] = REVERT
        os.environ["MUDIMODEM_DRY"] = "1"
        os.environ["MUDIMODEM_INFO_JSON"] = info.name
        os.environ["MUDIMODEM_BANDCACHE"] = cache.name
        os.environ["MUDIMODEM_LOG"] = log.name
        os.environ.pop("MUDIMODEM_MODEL", None)
        try:
            got = mudi.App([])._band_lists()
        finally:
            for k, v in old.items():
                if v is None:
                    os.environ.pop(k, None)
                else:
                    os.environ[k] = v
            for p in (info.name, cache.name, log.name):
                try:
                    os.unlink(p)
                except OSError:
                    pass
        self.assertIsNotNone(got)
        self.assertEqual(got["SA"], EU["SA"])
        self.assertEqual(got["SOURCE"], "live")
        self.assertEqual(got["NAME"], "RG650V-EU")
        self.assertNotIn("71", got["SA"].split(":"))


if __name__ == "__main__":
    unittest.main()
