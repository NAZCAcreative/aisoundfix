import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

from worker.pipeline.studio import limit_peaks, loudness, master_loudness, peak_db


def song(rate=44100, seconds=6):
    """A bass note with sharp hits, so loud targets need real limiting."""
    time = np.arange(rate * seconds) / rate
    tone = .08 * np.sin(2 * np.pi * 110 * time)
    hits = .7 * np.exp(-((time % .5) * 60)) * np.sin(2 * np.pi * 1800 * time)
    mono = (tone + hits).astype("float32")
    return np.stack([mono, mono * .8], axis=1), rate


class MasteringTest(unittest.TestCase):
    def test_quiet_target_is_one_gain(self):
        sound, rate = song()
        result, gain, limited = master_loudness(sound, rate, -23)
        self.assertFalse(limited)
        self.assertAlmostEqual(loudness(result, rate), -23, delta=.1)
        np.testing.assert_allclose(result, sound * gain, atol=1e-6)

    def test_loud_target_stays_under_the_true_peak_ceiling(self):
        sound, rate = song()
        result, _, limited = master_loudness(sound, rate, -9)
        self.assertTrue(limited)
        self.assertLessEqual(peak_db(result), -1 + .05)
        self.assertAlmostEqual(loudness(result, rate), -9, delta=.5)
        self.assertGreater(loudness(result, rate), loudness(sound, rate))

    def test_limiter_never_exceeds_ceiling_and_keeps_quiet_audio(self):
        sound, rate = song()
        result, limited = limit_peaks(sound, rate, .3)
        self.assertTrue(limited)
        self.assertLessEqual(float(np.max(np.abs(result))), .3 + 1e-6)
        untouched, limited = limit_peaks(sound * .1, rate, .3)
        self.assertFalse(limited)
        np.testing.assert_array_equal(untouched, sound * .1)

    def test_silence_is_left_alone(self):
        sound = np.zeros((44100, 2), dtype="float32")
        result, gain, limited = master_loudness(sound, 44100, -14)
        self.assertEqual((gain, limited), (1., False))
        np.testing.assert_array_equal(result, sound)


if __name__ == "__main__":
    unittest.main()
