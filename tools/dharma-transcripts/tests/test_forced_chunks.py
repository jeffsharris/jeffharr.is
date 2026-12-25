import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from dharma_transcripts import pipeline


class ForcedChunkTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.paths = pipeline.CorpusPaths(Path(tmp.name))
        self.talk = pipeline.Talk("test:1", "fixture", "1", "Title", "", "", "", "", None, None)
        self.state = pipeline.PipelineState(self.paths.state_path)
        self.args = (self.talk, self.paths, self.state, "", {}, "model", "model")
        self.encodes = []

        def download(talk, paths, *, force):
            dest = paths.audio(talk)
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_text("source marker")
            return dest

        def encode(command, *, check):
            self.assertEqual(command[0], "ffmpeg")
            path = Path(command[-1])
            self.encodes.append(path.name)
            path.write_text("fixture")

        def transcribe(*args, files, **kwargs):
            self.assertEqual(files[0][1].read_text(), "fixture")
            return {"segments": [{"start": 4, "text": "example"}]}

        for target, value in (
            ("CHUNK_SECONDS", 60),
            ("download_audio", download),
            ("ffprobe_duration", lambda path: 90),
            ("detect_silence_points", lambda path: []),
            ("correct_segments", lambda *a, **kw: {}),
            ("extract_references", lambda *a, **kw: {}),
            ("generate_episode_metadata", lambda *a, **kw: {}),
        ):
            self.replace(pipeline, target, new=value)
        self.replace(pipeline.subprocess, "run", side_effect=encode)
        self.transcribe = self.replace(pipeline, "multipart_request", side_effect=transcribe)

    def replace(self, obj, name, **kwargs):
        mock = patch.object(obj, name, **kwargs)
        self.addCleanup(mock.stop)
        return mock.start()

    def assert_transcribed_once(self):
        self.assertEqual(self.encodes, ["chunk-000.mp3", "chunk-001.mp3"])
        self.assertEqual(self.transcribe.call_count, 2)
        rows = pipeline.read_jsonl(self.paths.segments(self.talk))
        self.assertEqual([row["start"] for row in rows], [4, 61])

    def test_force_replaces_cached_transcript_with_one_encode_per_chunk(self):
        pipeline.write_json(self.paths.raw_transcript(self.talk), {})
        pipeline.append_jsonl(self.paths.segments(self.talk), [{"start": 99}])
        pipeline.process_talk(*self.args, force=True, skip_correct=True)
        self.assert_transcribed_once()
        self.assertEqual(self.state.get(self.talk)["status"], "transcribed_uncorrected")

    def test_forced_enrichment_chunks_once(self):
        pipeline.process_enriched_talk(*self.args, "", "", "", "", force=True, skip_artwork=True)
        self.assert_transcribed_once()
        self.assertEqual(self.state.get(self.talk)["status"], "enriched")

    def test_standalone_force_still_replaces_cached_chunks(self):
        pipeline.process_talk(*self.args, force=True, prepare_only=True)
        self.assertEqual(self.encodes, ["chunk-000.mp3", "chunk-001.mp3"])
        self.assertEqual(self.state.get(self.talk)["status"], "prepared")
        self.transcribe.assert_not_called()
        self.encodes.clear()
        pipeline.transcribe_chunks(self.talk, self.paths, "", {}, force=True)
        self.assert_transcribed_once()

    def test_damage_during_state_update_rebuilds_before_first_request(self):
        mark = self.state.mark

        def truncate_after_prepare(talk, **fields):
            mark(talk, **fields)
            if fields["status"] == "chunked":
                (self.paths.chunk_dir(talk) / "chunk-001.mp3").write_text("")
                self.encodes.clear()

        self.replace(self.state, "mark", side_effect=truncate_after_prepare)
        pipeline.process_talk(*self.args, force=True, skip_correct=True)
        self.assert_transcribed_once()
