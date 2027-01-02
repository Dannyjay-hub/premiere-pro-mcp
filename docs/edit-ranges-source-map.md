# Map edited transcript time to raw source ranges

`map_edit_ranges_to_source` reads one caller-selected interchange file with filesystem authority. It never contacts Premiere, opens referenced media, recognizes speech, creates subclips or applies an edit. Results prove declared linear timing only.

Pass an absolute `path`, exact `source_media` path/local file URL or asset ID, and either `ranges` (`start_seconds`, `end_seconds`, optional `id`) or `words` (`word`, `start`, `end`, optional `id`). Time starts at sequence-relative zero, with exclusive ends. Use `sequence_index` for multiple XML sequences and `track_type`/`track_index` for the intended FCP7 or OTIO track. A basename alone never selects media.

```json
{
  "path": "/scratch/edit.xml",
  "source_media": "/scratch/raw-speaker.mov",
  "ranges": [{"id": "answer", "start_seconds": "1", "end_seconds": "3"}]
}
```

For an edit with 0–2 seconds sourced from raw 10–12, then 2–4 sourced from raw 20–22, this request returns raw 11–12 and 20–21. The removed 12–20 interval is a discontinuity for review, never included in either segment. Other media and timeline gaps remain explicitly unmapped. Backward source jumps are flagged as reordered/repeated content. Every word row survives, including rows that collapse to zero sequence frames after snapping.

Requested/applied boundaries include exact decimal ticks and seconds. Edit boundaries snap to the nearest declared sequence frame. Source boundaries then use the source frames shown in that interval: a time inside a source frame counts as that frame, as Premiere displays it, and a frame still on screen at the end is included. `requested_source` keeps the time before this rounding. NTSC rates use rational clocks, including 24000/1001. Review any snapping flag before subsequent editing. Outputs are raw-file-relative, rather than time-of-day timecode.

## Supported declarations and refusals

- FCP7 `xmeml`: direct file-backed clips on one selected track; referenced file definitions, enabled state, declared rates and mixed-rate offsets. In/Out counts default to sequence-frame units, consistent with Apple's mixed-rate specification. Use `fcp7_source_frame_units: "source"` only after confirming a producer uses source-frame counts. A source/edit duration difference of exactly one frame is treated as exporter rounding: the edit duration is kept, the source Out follows it, and the segment is flagged `source_out_rounded_one_frame`. Any larger mismatch, transitions, nests, multicam, retiming and subframe adjustments refuse. Non-timing filters are flagged and their appearance is not evaluated.
- FCPXML: flat primary spine of asset clips and gaps, direct asset media, rational seconds and declared frame duration. Asset start timecode is subtracted to recover raw-file zero. Nonzero sequence timecode origins, nested composition, adjusted/retimed clips and non-primary lanes refuse.
- OTIO: the existing bounded linear Timeline.1 subset, without effects/nests/transitions or unresolved inspection warnings. ExternalReference `available_range.start_time` establishes raw-media origin. Missing origin refuses unless `assume_otio_zero_origin: true`; the explicit assumption appears in results.

Conflicting declarations, overlaps, invalid intervals and unresolved references refuse. Media identity comes from interchange declarations, not file inspection. Declared duration bounds are checked when present. A successful mapping does not establish that a producer exported the intended track or correct source interpretation; compare representative raw frames before using the result.

## Limits and verification

Input is a regular UTF-8 file of at most 10 MiB. XML uses the existing bounded well-formedness gate with a 400,000-element cap for timeline interchange (a 30-minute remote-recorder interview export is about 75,000 elements) and 64 levels, without resolving DTDs/entities. At most 2,000 clips and input ranges; pages default to 50 ranges, maximum 200, with 1,000 output segments per page, 128 per range and 200,000 output characters. Reduce `range_limit` or split input ranges when a result exceeds bounds. The returned artifact hash identifies the bytes read.

Synthetic fixtures cover source cuts, gaps, reordered material, differing clocks, NTSC timing, exact boundaries, escaped paths, origin subtraction, paging, refusals and authority. Checked on Premiere 26.5.2 (macOS): three sequences (25, 23.976 and 29.97 fps) with 25, 23.976, 29.97 and 50 fps clips were exported as FCP7 XML. The mapped source frame matched the frame number in Premiere's own exported picture in 108 of 108 samples. Premiere writes In/Out in sequence frames, the default here. This check did not cover other producers, audio tracks, FCPXML or OTIO. No live driver is needed to call this local tool.

Timing references: [Apple FCP7 elements and mixed-rate offsets](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/FinalCutPro_XML/Elements/Elements.html), [FCP7 timing basics](https://developer.apple.com/library/archive/documentation/AppleApplications/Reference/FinalCutPro_XML/Basics/Basics.html), [FCPXML asset clips](https://developer.apple.com/documentation/professional-video-applications/asset-clip), [OTIO time ranges](https://opentimelineio.readthedocs.io/en/latest/tutorials/time-ranges.html).
