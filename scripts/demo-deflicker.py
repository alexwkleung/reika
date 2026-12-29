# Replaces torn frames with the last good frame. Torn: a text row suddenly much shorter than in the
# last good frame, and back to that length in the next frame, or within RUN frames when it is the
# screen's last line. Reads/writes raw rgb24 on stdin/stdout.
import sys, numpy as np
from collections import deque
W, H = int(sys.argv[1]), int(sys.argv[2])
size = W * H * 3
BAND = 6          # px rows per band
DROP = 60         # px shorter than before and after = torn
AGREE = 40        # before and after within this of each other
RUN = 3           # torn frames in a row; a tear can outlast one frame at 12 fps
def read():
    b = sys.stdin.buffer.read(size)
    return np.frombuffer(b, np.uint8).reshape(H, W, 3) if len(b) == size else None
def extents(f):
    bg = f[5, 5].astype(int)
    fg = (np.abs(f.astype(int) - bg).max(axis=2) > 40)
    cols = np.where(fg, np.arange(W), -1)
    rows = cols.max(axis=1)
    return rows[: H - H % BAND].reshape(-1, BAND).max(axis=1)
def torn(ec, ep, en):
    return (ec < np.minimum(ep, en) - DROP) & (np.abs(ep - en) < AGREE)
def is_torn(ec, ep, later):
    if later and torn(ec, ep, later[0]).any(): return True
    # Scrolling can look like a longer tear, but only a tear takes the screen's last line with it.
    inked = np.where(ep >= 0)[0]
    return len(inked) > 0 and any(torn(ec, ep, en)[inked[-1]] for en in later[1:])
out = sys.stdout.buffer
last_good = read()
if last_good is None: sys.exit()
out.write(last_good.tobytes())
ep = extents(last_good); fixed = 0
ahead = deque()   # (frame, extents): the current frame, then up to RUN after it
def fill():
    while len(ahead) <= RUN:
        f = read()
        if f is None: return
        ahead.append((f, extents(f)))
fill()
while ahead:
    cur, ec = ahead.popleft()
    fill()
    if is_torn(ec, ep, [e for _, e in ahead]):
        fixed += 1
    else:
        last_good, ep = cur, ec
    out.write(last_good.tobytes())
print(f"replaced {fixed} torn frames", file=sys.stderr)
