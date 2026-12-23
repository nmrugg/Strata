"""0.2.25: the Monitor's Conversation cache card reads strata-inkling's own park / put-back / disk lines (ink_serve.h), and says it is on when the engine keeps conversations
(--slot-cache-mib: INFO slot_cache_mib; the disk layer: its "conversation cache on" line)."""
import tempfile
import unittest
from pathlib import Path

from serve.server import ConvCacheLog
from serve.server_parts.engines import conversation_cache_view

PARK = "[ink-serve] slot 0: conversation of 42000 tokens parked in host RAM (710 MiB; 1 parked, 710 of 4096 MiB)\n"
BACK = "[ink-serve] slot 0: parked conversation of 42000 tokens put back (0 parked, 0 MiB)\n"
DROP = "[ink-serve] parked conversation of 9000 tokens dropped (the budget is full)\n"
NOFIT = "[ink-serve] a conversation of 90000 tokens (1500 MiB) does not fit the 1024 MiB slot cache: not parked\n"
DISK_ON = "[ink-serve] conversation cache on: /x/conv, 0 conversation file(s), 0 of 8192 MiB (0 of another build / damaged removed)\n"
WRITE = "[ink-serve] slot 0: conversation of 42000 tokens written to the conversation cache (710 MiB, 0.50 s; 1 file(s), 710 of 8192 MiB)\n"
READ = "[ink-serve] slot 0: conversation of 42000 tokens read from the conversation cache (710 MiB, 0.40 s)\n"


def poll(*lines):
    with tempfile.TemporaryDirectory() as d:
        log = Path(d) / "engine.log"
        log.write_text("".join(lines), encoding="utf-8")
        return ConvCacheLog().poll(str(log), 0)


class InklingCard(unittest.TestCase):
    def test_a_park_and_a_put_back_count_and_move_the_bytes(self):
        st = poll(PARK)
        self.assertEqual((st["parked"], st["parks"], st["restores"], st["last_event"], st["last_tokens"]), (1, 1, 0, "parked", 42000))
        self.assertEqual(st["bytes"], 710 * 1048576)
        st = poll(PARK, BACK)
        self.assertEqual((st["parked"], st["parks"], st["restores"], st["last_event"], st["bytes"]), (0, 1, 1, "restored", 0))

    def test_a_dropped_conversation_is_an_eviction_and_one_that_does_not_fit_is_refused(self):
        st = poll(PARK, DROP, NOFIT)
        self.assertEqual(st["evictions"], 1)
        self.assertEqual(st["refused"], {"budget": 1})

    def test_the_disk_layer_counts_writes_and_reads_and_a_park_is_not_counted_twice(self):
        st = poll(DISK_ON, WRITE, PARK)
        self.assertTrue(st["disk_on"])
        self.assertEqual((st["parks"], st["disk_writes"], st["disk_files"]), (1, 1, 1))
        st = poll(DISK_ON, WRITE, PARK, WRITE, PARK, READ)
        self.assertEqual((st["parks"], st["disk_writes"], st["disk_reads"], st["restores"], st["last_event"]), (2, 2, 1, 1, "restored from disk"))

    def test_disk_only_a_write_is_the_park(self):
        st = poll(DISK_ON, WRITE, WRITE, READ)
        self.assertEqual((st["parks"], st["restores"], st["parked"]), (2, 1, 0))

    def test_the_card_is_on_with_a_slot_cache_or_the_disk_layer_and_off_without(self):
        none = conversation_cache_view({}, [], {}, poll())
        self.assertFalse(none["enabled"])
        ram = conversation_cache_view({"slot_cache_mib": "4096"}, [], {}, poll(PARK))
        self.assertTrue(ram["enabled"])
        self.assertEqual((ram["budget_mib"], ram["parks"]), (4096, 1))
        self.assertFalse(conversation_cache_view({"slot_cache_mib": 0}, [], {}, poll())["enabled"])      # a load that cannot park announces 0
        disk = conversation_cache_view({"slot_cache_mib": 0}, [], {}, poll(DISK_ON))
        self.assertTrue(disk["enabled"])
        self.assertTrue(disk["disk_on"])

    def test_the_strata_engines_own_budget_still_wins(self):
        view = conversation_cache_view({"conversation_cache_mib": 8192, "slot_cache_mib": 64}, [], {}, poll())
        self.assertEqual(view["budget_mib"], 8192)


class QwenHostTier(unittest.TestCase):
    """The Qwen host announces its own SSD tier; the card read it as "off" until 2026-12-23.

    Both lines below are verbatim from this box's engine log (the first is the old default, sized to a quarter
    of a nearly full `/`; the second is what `--conversation-spill-dir /d2 … --conversation-spill-mib 32768
    --conversation-spill-persist` prints). The card used to answer `disk_on: false, disk_cap_mib: 0` for both,
    because only `[ink-serve]` disk lines were parsed — which is exactly how the owner ended up checking a tier
    that had been on the whole time."""
    TIER_PLAIN = ("strata serve: conversation cache: SSD tier in /programs/Strata-data/conversation-spill/"
                  "385937-d407da2118d430e3, up to 5436 MiB\n")
    TIER_PERSIST = ("strata serve: conversation cache: SSD tier in /d2/storage/llm/conversation-spill/"
                    "fp-9eaf9fae0fc37518, up to 32768 MiB, kept across restarts: 0 conversations adopted from "
                    "the last run, 0 MiB\n")
    TIER_ADOPTED = ("strata serve: conversation cache: SSD tier in /d2/storage/llm/conversation-spill/"
                    "fp-9eaf9fae0fc37518, up to 32768 MiB, kept across restarts: 2 conversations adopted from "
                    "the last run, 13338.4 MiB\n")
    PARKED = ("strata serve: conversation cache: parked 138575 tokens in 981.1 ms; parked=1 bytes=2944977304 "
              "evictions=0 snapshot_bytes=2944977304 reused_kv_bytes=0\n")

    def test_the_announcement_turns_the_disk_layer_on(self):
        st = poll(self.TIER_PLAIN)
        self.assertTrue(st["disk_on"], "an announced tier IS the disk layer being on")
        self.assertEqual(st["disk_cap_mib"], 5436.0)
        self.assertTrue(st["disk_dir"].endswith("385937-d407da2118d430e3"))
        self.assertEqual(st["last_event"], "disk tier on")

    def test_persistence_reports_what_came_back_from_the_last_run(self):
        st = poll(self.TIER_PERSIST)
        self.assertEqual((st["disk_cap_mib"], st["disk_adopted"], st["disk_adopted_mib"]), (32768.0, 0, 0.0))
        st = poll(self.TIER_ADOPTED)
        self.assertEqual((st["disk_adopted"], st["disk_adopted_mib"]), (2, 13338.4),
                         "a resumed conversation is the whole point of --conversation-spill-persist")

    def test_the_card_says_on_from_the_tier_alone(self):
        """`enabled` came from the budget or an inkling disk line; a Qwen engine that spills to disk was reported
        off. The tier line must be enough even when the engine's INFO carries no cache budget at all."""
        view = conversation_cache_view({}, [], {}, poll(self.TIER_PLAIN))
        self.assertTrue(view["enabled"])
        self.assertEqual((view["disk_cap_mib"], view["disk_dir"]), (5436.0, view["disk_dir"]))

    def test_a_park_after_the_tier_line_still_counts(self):
        st = poll(self.TIER_PERSIST, self.PARKED)
        self.assertEqual((st["parks"], st["parked"], st["bytes"], st["last_tokens"]), (1, 1, 2944977304, 138575))
        self.assertEqual(st["disk_cap_mib"], 32768.0, "and the tier fields survive the later line")


if __name__ == "__main__":
    unittest.main()
