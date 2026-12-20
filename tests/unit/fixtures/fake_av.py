"""A stand-in for PyAV (`av`) holding a clip's frames and sound losslessly, for the video_generation pack's unit suite
(tests/unit/video-generation-engine.test.ts), which has numpy and Pillow but no av.

It implements exactly what python/video/encode.py touches, and records each encode in `ENCODES`:

- **writing by encoding**: `av.open(path, "w", options=…)` with `metadata`; `add_stream("libx264", rate=…)` with a
  stream's `width`, `height`, `pix_fmt`, `options` and `encode`; `add_stream("aac", rate=…)` with `layout`, `bit_rate`
  and `encode`; `VideoFrame.from_ndarray`, `AudioFrame.from_ndarray` and `container.mux`;
- **reading**: `av.open(path)` with `metadata`, `streams.video` and `streams.audio`, a stream's `average_rate`,
  `frames`, `time_base` and `codec_context` (`name`, `width`, `height`, `pix_fmt`, `sample_rate`, `layout`,
  `extradata`), `decode` yielding frames with `to_ndarray`, and `demux` yielding packets;
- **writing by stream copy** (docs/plans/archive/film-crew.md R23): `add_stream_from_template`, a packet's `stream`, `pts`,
  `dts` and `duration`, and `container.mux` of packets, which refuses a stream whose decode times do not rise, as
  FFmpeg's muxer does.

What it models of the real thing, each measured with PyAV 19.0.2 (evals/probes/film-crew-step5-2026-11-16/):

- a video packet is one frame, 512 ticks of the 1/15,360 time base, its decode time two frames before its picture
  time (B-frames), so a file's first decode time is -1,024;
- an AAC stream is packets of 1,024 samples: a priming packet at -1,024, which a player skips at the start of a file
  and plays (as near silence) anywhere else, then the sound, its last packet's duration cut to the samples that are
  real — a packet that, anywhere but at the end of a file, plays its whole 1,024 samples;
- a stream's `extradata` holds what its parameter sets do — the codec, the size and the encoder's constants — and not
  its rate (`crf`, `maxrate`, `bufsize`), so two encodes at different bit rates have the same.

A file is one JSON header line (the comment, the rate, the frames' shape, each stream's parameters and the sound's
packets), the raw uint8 frames, the sound's float32 samples, then `PAD` zero bytes: a test raises `PAD` to make a file
over the limit. A test writes a header by hand for a file the pack never writes: `claims`, a frame count the frames do
not keep; `shape` null, no video stream; `soundStreams`, the one sound stream listed that many times; the sound's
`format`, the sample format it decodes as (planar float, `fltp`, when absent).

An encoder buffers, as x264's lookahead and AAC's priming do: it holds the last `DELAY[kind]` frames it was given and
hands out a packet for a frame only when a later frame pushes it out, the rest at its flush (`encode()`). A written
file holds what was muxed and nothing else, so an encode that drops a mux, or never flushes, writes a file short of
the frames or the sound it was given, as PyAV would (the unit-test review of 28618774, R1-MCK-001). Imported by the
fixture scripts as `av` (`sys.modules["av"] = fake_av`); numpy only.
"""

from __future__ import annotations

import json
from fractions import Fraction
from pathlib import Path
from typing import Any, Iterator

import numpy as np

ENCODES: list[dict[str, Any]] = []
PAD = [0]
#: The video track's ticks a frame, and an AAC packet's samples.
TICKS, PACKET = 512, 1024
#: The options an encode's rate is set by: everything else is in the stream's parameter sets.
RATE_OPTIONS = ("crf", "maxrate", "bufsize")
#: The frames an encoder holds before it hands out a packet, by the stream's kind: what only its flush gives back.
DELAY = {"video": 2, "audio": 1}


class VideoFrame:
    def __init__(self, array: Any) -> None:
        self.array = array

    @staticmethod
    def from_ndarray(array: Any, format: str) -> "VideoFrame":  # noqa: A002 - PyAV's name
        if format != "rgb24":
            raise ValueError(f"the fake reads rgb24 only, not {format}")
        return VideoFrame(np.array(array, dtype=np.uint8))

    def to_ndarray(self, format: str) -> Any:  # noqa: A002 - PyAV's name
        if format != "rgb24":
            raise ValueError(f"the fake writes rgb24 only, not {format}")
        return self.array


class _Named:
    def __init__(self, name: str, nb_channels: int = 0) -> None:
        self.name, self.nb_channels = name, nb_channels


class AudioFrame:
    """Planar float sound, (channels, samples), as the AAC decoder gives it and its encoder takes it."""

    def __init__(self, array: Any, format: str = "fltp") -> None:  # noqa: A002 - PyAV's name
        self.array, self.samples, self.format = array, int(array.shape[1]), _Named(format)
        self.sample_rate, self.pts = 0, None

    @staticmethod
    def from_ndarray(array: Any, format: str, layout: str) -> "AudioFrame":  # noqa: A002 - PyAV's name
        if format != "fltp" or layout != "stereo":
            raise ValueError(f"the fake reads fltp stereo only, not {format} {layout}")
        if array.dtype != np.float32 or array.ndim != 2 or array.shape[0] != 2 or not array.flags["C_CONTIGUOUS"]:
            raise ValueError(f"fltp stereo is contiguous float32 (2, n), not {array.dtype} {array.shape}")
        return AudioFrame(np.array(array))

    def to_ndarray(self) -> Any:
        return self.array


class _Context:
    def __init__(self, **fields: Any) -> None:
        self.__dict__.update(fields)


class Packet:
    """One frame's or one AAC packet's worth of a stream: its times in the stream's time base, and what it holds."""

    def __init__(self, stream: Any, pts: int | None, dts: int | None, duration: int, payload: Any) -> None:
        self.stream, self.pts, self.dts, self.duration, self.payload = stream, pts, dts, duration, payload
        self.size = 0 if payload is None else int(payload.nbytes)


class _Stream:
    def __init__(self, kind: str, codec: str, rate: Any) -> None:
        self.type, self.codec, self.average_rate = kind, codec, rate
        self.width = self.height = 0
        self.pix_fmt = ""
        self.layout: Any = ""
        self.bit_rate = 0
        self.options: dict[str, str] = {}
        self.held: list[Any] = []
        self.muxed: list[Any] = []
        self.packets: list[Packet] = []
        self.frames = 0
        self.time_base = Fraction(1, 1)
        self.codec_context: Any = None
        self.sample_format = "fltp"
        self.packet_times: list[list[int]] = []

    def encode(self, frame: Any = None) -> list["_Encoded"]:
        """The packets `frame` pushes out of the encoder's buffer of DELAY frames; every frame it holds when `frame` is
        None (the flush)."""
        if frame is not None:
            self.held.append(frame.array)
        keep = 0 if frame is None else DELAY[self.type]
        out = []
        while len(self.held) > keep:
            out.append(_Encoded(self, self.held.pop(0)))
        return out


class _Encoded:
    """An encoder's packet: one frame of its stream, which the file holds only once `mux` is given it."""

    def __init__(self, stream: _Stream, payload: Any) -> None:
        self.stream, self.payload = stream, payload


class _Streams:
    def __init__(self, video: list[_Stream], audio: list[_Stream]) -> None:
        self.video, self.audio = video, audio


def _extradata(params: dict[str, Any]) -> bytes:
    return json.dumps(params, sort_keys=True).encode()


def _sound_packets(samples: Any) -> tuple[list[list[int]], Any]:
    """An encode's AAC packets, each [pts, duration], and their samples end to end: the priming packet, then the sound
    in 1,024s, the last padded with zeros to a whole packet and its duration the real samples."""
    count = len(samples)
    full = -(-count // PACKET) * PACKET
    padded = np.zeros((PACKET + full, 2), np.float32)
    padded[PACKET:PACKET + count] = samples
    times = [[-PACKET, PACKET]] + [[at, min(PACKET, count - at)] for at in range(0, count, PACKET)]
    return times, padded


class _Container:
    def __init__(self, path: str, mode: str, options: dict[str, str] | None) -> None:
        self.path, self.mode, self.options = Path(path), mode, options
        self.metadata: dict[str, str] = {}
        self._video: _Stream | None = None
        self._audio: _Stream | None = None
        self._frames: Any = None
        if mode == "r":
            self._read()

    # --- reading ---

    def _read(self) -> None:
        with self.path.open("rb") as f:
            header = json.loads(f.readline())
            shape = None if header["shape"] is None else tuple(header["shape"])
            if shape is not None:
                self._frames = np.frombuffer(f.read(int(np.prod(shape))), dtype=np.uint8).reshape(shape)
            sound = header.get("audio")
            if sound is not None:
                self._sound = np.frombuffer(f.read(len(sound["packets"]) * PACKET * 2 * 4),
                                            dtype=np.float32).reshape(-1, 2)
        self.metadata = {"comment": header["comment"]} if header["comment"] else {}
        streams_video = []
        if shape is not None:
            video = _Stream("video", "h264", Fraction(header["rate"]))
            params = header.get("video", {"codec": "libx264"})
            # `claims` is a header that says another count than the file's frames (a test writes one by hand).
            video.frames = header.get("claims", shape[0])
            video.time_base = Fraction(1, int(Fraction(header["rate"]) * TICKS))
            video.codec_context = _Context(name="h264", width=shape[2], height=shape[1],
                                           pix_fmt=params.get("pix_fmt", ""), extradata=_extradata(params))
            self._video = video
            streams_video = [video]
        streams_audio = []
        if sound is not None:
            audio = _Stream("audio", sound["codec"], sound["rate"])
            audio.time_base = Fraction(1, sound["rate"])
            audio.frames = len(sound["packets"])
            audio.packet_times = sound["packets"]
            audio.codec_context = _Context(
                name=sound["codec"], sample_rate=sound["rate"], layout=_Named(sound["layout"], sound["channels"]),
                extradata=_extradata({k: sound[k] for k in ("codec", "rate", "layout", "channels")}))
            audio.sample_format = sound.get("format", "fltp")
            self._audio = audio
            streams_audio = [audio] * header.get("soundStreams", 1)
        self.streams = _Streams(streams_video, streams_audio)

    def _played(self) -> Any:
        """The sound a player hears: every packet's 1,024 samples but those before time 0 (the first priming
        packet), the last packet cut to its duration."""
        assert self._audio is not None
        times = self._audio.packet_times
        parts = [self._sound[k * PACKET:(k + 1) * PACKET] for k, (pts, _) in enumerate(times) if pts >= 0]
        if parts:
            parts[-1] = parts[-1][:times[-1][1]]
        return np.concatenate(parts) if parts else np.zeros((0, 2), np.float32)

    def decode(self, stream: _Stream) -> Iterator[Any]:
        if stream.type == "video":
            return (VideoFrame(f) for f in self._frames)
        played = self._played()
        return (AudioFrame(np.ascontiguousarray(played[at:at + PACKET].T), stream.sample_format)
                for at in range(0, len(played), PACKET))

    def demux(self, *streams: _Stream) -> Iterator[Packet]:
        """Every packet of `streams` in decode order, by its time in seconds, then one empty packet a stream."""
        packets: list[Packet] = []
        for stream in streams:
            if stream.type == "video":
                packets += [Packet(stream, i * TICKS, (i - 2) * TICKS, TICKS, f) for i, f in enumerate(self._frames)]
            else:
                packets += [Packet(stream, pts, pts, duration, self._sound[k * PACKET:(k + 1) * PACKET])
                            for k, (pts, duration) in enumerate(stream.packet_times)]
        packets.sort(key=lambda p: p.dts * p.stream.time_base)
        yield from packets
        for stream in streams:
            yield Packet(stream, None, None, 0, None)

    # --- writing ---

    def add_stream(self, codec: str, rate: Any, **kwargs: Any) -> _Stream:
        if codec == "aac":
            self._audio = _Stream("audio", codec, rate)
            return self._audio
        self._video = _Stream("video", codec, rate)
        return self._video

    def add_stream_from_template(self, template: _Stream) -> _Stream:
        copy = _Stream(template.type, template.codec, template.average_rate)
        copy.codec_context, copy.time_base = template.codec_context, template.time_base
        if template.type == "video":
            self._video = copy
        else:
            self._audio = copy
        return copy

    def mux(self, packet: Any) -> None:
        if isinstance(packet, _Encoded):
            if packet.stream is not self._video and packet.stream is not self._audio:
                raise ValueError(f"a {packet.stream.type} packet of a stream this file does not hold")
            packet.stream.muxed.append(packet.payload)
            return
        stream = packet.stream
        if stream.packets and packet.dts <= stream.packets[-1].dts:
            raise ValueError(f"non monotonically increasing dts to muxer in the {stream.type} stream: "
                             f"{stream.packets[-1].dts} >= {packet.dts}")
        stream.packets.append(Packet(stream, packet.pts, packet.dts, packet.duration, packet.payload))

    def __enter__(self) -> "_Container":
        return self

    def __exit__(self, *exc: Any) -> None:
        if self.mode != "w" or exc[0] is not None:
            return
        v = self._video
        assert v is not None
        copied = bool(v.packets)
        sound: dict[str, Any] | None = None
        sound_data = np.zeros((0, 2), np.float32)
        if copied:
            frames = np.stack([p.payload for p in sorted(v.packets, key=lambda p: p.pts)])
            params = json.loads(v.codec_context.extradata)
            rate = str(v.average_rate)
            if self._audio is not None:
                context = self._audio.codec_context
                sound = {"codec": context.name, "rate": context.sample_rate, "layout": context.layout.name,
                         "channels": context.layout.nb_channels,
                         "packets": [[p.pts, p.duration] for p in self._audio.packets]}
                sound_data = np.concatenate([p.payload for p in self._audio.packets])
        else:
            if not v.muxed:
                raise ValueError(f"{self.path}: no video packet was muxed")
            frames = np.stack(v.muxed)
            params = {"codec": v.codec, "pix_fmt": v.pix_fmt, "size": [v.width, v.height],
                      **{k: o for k, o in v.options.items() if k not in RATE_OPTIONS}}
            rate = str(v.average_rate)
            entry: dict[str, Any] = {"codec": v.codec, "pix_fmt": v.pix_fmt, "options": dict(v.options),
                                     "size": [v.width, v.height], "rate": rate, "frames": len(frames)}
            if self.options is not None:
                entry["container"] = dict(self.options)
            if self._audio is not None:
                a = self._audio
                samples = (np.concatenate([f.T for f in a.muxed]) if a.muxed
                           else np.zeros((0, 2), np.float32))
                times, sound_data = _sound_packets(samples)
                sound = {"codec": a.codec, "rate": a.average_rate, "layout": a.layout, "channels": 2,
                         "packets": times}
                entry["audio"] = {"codec": a.codec, "rate": a.average_rate, "layout": a.layout,
                                  "bit_rate": a.bit_rate, "samples": len(samples)}
            ENCODES.append(entry)
        header = {"comment": self.metadata.get("comment", ""), "rate": rate, "shape": list(frames.shape)}
        if copied or self.options is not None or sound is not None:
            # A film's file (concat's or join's) carries its streams' parameters; a clip's keeps the header it had.
            header = {**header, "video": params, "audio": sound}
        with self.path.open("wb") as f:
            f.write(json.dumps(header).encode() + b"\n")
            f.write(frames.tobytes())
            f.write(np.ascontiguousarray(sound_data, dtype=np.float32).tobytes())
            f.write(b"\0" * PAD[0])


def open(path: str, mode: str = "r", options: dict[str, str] | None = None) -> _Container:  # noqa: A001 - PyAV's name
    return _Container(path, mode, options)
