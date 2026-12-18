"""Analyze 1280x800 landscape screenrecord clips of the Xiaomi tablet's 3-column grid.

Usage: python gallery-frames.py baseline.mp4 trial1.mp4 trial2.mp4 ...
The first clip must end on a verified complete page. All other clips must show
the same photos and layout. No recording or device control happens here.
"""
import argparse
from pathlib import Path
from statistics import median

import cv2
import numpy as np


def regions(frame):
    yield frame[697:758, 456:498]  # selected local tab
    yield frame[162:200, 839:944]  # select loaded items label
    for y in (247, 454):
        for x in (353, 563, 773):
            yield frame[y:y + 140, x:x + 155]  # exclude checkbox and borders


def analyze(path, reference):
    video = cv2.VideoCapture(str(path))
    stamps, samples = [], []
    try:
        while True:
            ok, frame = video.read()
            if not ok:
                break
            if frame.shape[:2] != (800, 1280):
                raise ValueError(f'{path}: expected a 1280x800 recording')
            stamps.append(round(video.get(cv2.CAP_PROP_POS_MSEC)))
            samples.append([roi.copy() for roi in regions(frame)])
    finally:
        video.release()
    if len(stamps) < 2 or stamps[-1] <= 0 or any(np.diff(stamps) < 0):
        raise ValueError(f'{path}: invalid frame timestamps')
    final = samples[-1]
    if reference and any(cv2.absdiff(a, b).mean() > 5 for a, b in zip(reference, final)):
        raise ValueError(f'{path}: final grid differs from the reference')

    def settled(index, threshold):
        # First frame after the last mismatch, so transient matches do not count.
        diffs = [cv2.absdiff(sample[index], final[index]).mean() for sample in samples]
        if diffs[0] <= threshold:
            raise ValueError(f'{path}: region {index} already settled at the start')
        return stamps[1 + max(i for i, diff in enumerate(diffs) if diff > threshold)]

    start = settled(0, 6)
    tiles = [settled(i, 5) - start for i in range(2, 8)]
    label = settled(1, 4) - start
    if min(tiles + [label]) < 0 or start < 200:
        raise ValueError(f'{path}: check local tab transition')
    return final, (min(tiles), max(tiles), label)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('clips', nargs='+', type=Path)
    args = parser.parse_args()
    reference = None
    results = []
    print('clip,first_tile_ms,six_tiles_ms,selection_label_ms')
    for path in args.clips:
        final, metrics = analyze(path, reference)
        if reference is None:
            reference = final
        results.append(metrics)
        print(path.name, *metrics, sep=',')
    print('median', *map(median, zip(*results)), sep=',')


if __name__ == '__main__':
    main()
