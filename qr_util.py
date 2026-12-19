"""Pure-Python ISO/IEC 18004 QR Code SVG generator (Byte mode, ECC Level M, Versions 1-10)."""

from xml.sax.saxutils import escape

# Version specs for Error Correction Level M:
# (total_codewords, ec_codewords_per_block, num_blocks_g1, data_cw_g1, num_blocks_g2, data_cw_g2, alignment_centers)
_VERSION_SPECS_M = {
    1: (26, 10, 1, 16, 0, 0, ()),
    2: (44, 16, 1, 28, 0, 0, (6, 18)),
    3: (70, 26, 1, 44, 0, 0, (6, 22)),
    4: (100, 18, 2, 32, 0, 0, (6, 26)),
    5: (134, 24, 2, 43, 0, 0, (6, 30)),
    6: (172, 16, 4, 27, 0, 0, (6, 34)),
    7: (196, 18, 4, 31, 0, 0, (6, 22, 38)),
    8: (242, 22, 2, 38, 2, 39, (6, 24, 42)),
    9: (292, 22, 3, 36, 2, 37, (6, 26, 46)),
    10: (346, 26, 4, 43, 1, 44, (6, 28, 50)),
}

# Galois field GF(256) with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
_GF_EXP = [0] * 512
_GF_LOG = [0] * 256
_x = 1
for _i in range(255):
    _GF_EXP[_i] = _x
    _GF_LOG[_x] = _i
    _x <<= 1
    if _x & 0x100:
        _x ^= 0x11D
for _i in range(255, 512):
    _GF_EXP[_i] = _GF_EXP[_i - 255]


def _gf_mul(a, b):
    if a == 0 or b == 0:
        return 0
    return _GF_EXP[_GF_LOG[a] + _GF_LOG[b]]


def _rs_generator_poly(degree):
    g = [1]
    for i in range(degree):
        ng = [0] * (len(g) + 1)
        alpha = _GF_EXP[i]
        for j, coef in enumerate(g):
            ng[j] ^= coef
            ng[j + 1] ^= _gf_mul(coef, alpha)
        g = ng
    return g


def _rs_remainder(data, degree):
    gen = _rs_generator_poly(degree)
    res = list(data) + [0] * degree
    for i in range(len(data)):
        coef = res[i]
        if coef != 0:
            for j in range(1, len(gen)):
                res[i + j] ^= _gf_mul(gen[j], coef)
    return res[len(data):]


def _bch_format(data_5bit):
    """15-bit BCH(15,5) format info masked with 0x5412."""
    d = data_5bit << 10
    gen = 0x537
    rem = d
    for i in range(14, 9, -1):
        if rem & (1 << i):
            rem ^= gen << (i - 10)
    return ((data_5bit << 10) | rem) ^ 0x5412


def _bch_version(version):
    """18-bit BCH(18,6) version info (versions >= 7)."""
    d = version << 12
    gen = 0x1F25
    rem = d
    for i in range(17, 11, -1):
        if rem & (1 << i):
            rem ^= gen << (i - 12)
    return (version << 12) | rem


def _choose_version(byte_len):
    for v in range(1, 11):
        _, _, b1, d1, b2, d2, _ = _VERSION_SPECS_M[v]
        cap_cw = b1 * d1 + b2 * d2
        cc_bits = 8 if v <= 9 else 16
        cap_bytes = (cap_cw * 8 - 4 - cc_bits) // 8
        if byte_len <= cap_bytes:
            return v
    raise ValueError("QR payload too long (max 213 bytes)")


def _encode_data_codewords(payload_bytes, version):
    _, ec_cw, b1, d1, b2, d2, _ = _VERSION_SPECS_M[version]
    total_data_cw = b1 * d1 + b2 * d2
    cc_bits = 8 if version <= 9 else 16

    bits = []

    def add_bits(val, length):
        for i in range(length - 1, -1, -1):
            bits.append((val >> i) & 1)

    # Mode indicator: Byte (0100)
    add_bits(0b0100, 4)
    add_bits(len(payload_bytes), cc_bits)
    for b in payload_bytes:
        add_bits(b, 8)

    # Terminator
    max_bits = total_data_cw * 8
    term_len = min(4, max_bits - len(bits))
    add_bits(0, term_len)

    # Pad to byte boundary
    while len(bits) % 8 != 0:
        bits.append(0)

    # Pack into bytes
    cw = []
    for i in range(0, len(bits), 8):
        val = 0
        for b in bits[i:i + 8]:
            val = (val << 1) | b
        cw.append(val)

    # Pad codewords alternating 0xEC, 0x11
    pad_idx = 0
    while len(cw) < total_data_cw:
        cw.append(0xEC if pad_idx % 2 == 0 else 0x11)
        pad_idx += 1

    # Split into blocks and compute ECC
    data_blocks = []
    ec_blocks = []
    offset = 0
    for _ in range(b1):
        blk = cw[offset:offset + d1]
        offset += d1
        data_blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_cw))
    for _ in range(b2):
        blk = cw[offset:offset + d2]
        offset += d2
        data_blocks.append(blk)
        ec_blocks.append(_rs_remainder(blk, ec_cw))

    # Interleave data codewords, then EC codewords
    interleaved = []
    max_d = max(len(b) for b in data_blocks)
    for i in range(max_d):
        for blk in data_blocks:
            if i < len(blk):
                interleaved.append(blk[i])
    for i in range(ec_cw):
        for blk in ec_blocks:
            interleaved.append(blk[i])

    out_bits = []
    for byte in interleaved:
        for i in range(7, -1, -1):
            out_bits.append((byte >> i) & 1)
    return out_bits


def _make_base_matrix(version):
    size = 17 + 4 * version
    modules = [[None] * size for _ in range(size)]
    reserved = [[False] * size for _ in range(size)]

    def set_mod(r, c, val):
        if 0 <= r < size and 0 <= c < size:
            modules[r][c] = bool(val)
            reserved[r][c] = True

    def place_finder(top, left):
        for dr in range(-1, 8):
            for dc in range(-1, 8):
                r, c = top + dr, left + dc
                if not (0 <= r < size and 0 <= c < size):
                    continue
                if 0 <= dr <= 6 and 0 <= dc <= 6:
                    dark = (
                        dr in (0, 6)
                        or dc in (0, 6)
                        or (2 <= dr <= 4 and 2 <= dc <= 4)
                    )
                    set_mod(r, c, dark)
                else:
                    set_mod(r, c, False)

    place_finder(0, 0)
    place_finder(0, size - 7)
    place_finder(size - 7, 0)

    # Alignment patterns
    centers = _VERSION_SPECS_M[version][6]
    for cy in centers:
        for cx in centers:
            if reserved[cy][cx]:
                continue
            for dr in range(-2, 3):
                for dc in range(-2, 3):
                    dark = max(abs(dr), abs(dc)) in (0, 2)
                    set_mod(cy + dr, cx + dc, dark)

    # Timing patterns
    for i in range(8, size - 8):
        if not reserved[6][i]:
            set_mod(6, i, i % 2 == 0)
        if not reserved[i][6]:
            set_mod(i, 6, i % 2 == 0)

    # Dark module
    set_mod(4 * version + 9, 8, True)

    # Reserve format info areas
    for i in range(9):
        if not reserved[8][i]:
            set_mod(8, i, False)
        if not reserved[i][8]:
            set_mod(i, 8, False)
    for i in range(8):
        if not reserved[8][size - 1 - i]:
            set_mod(8, size - 1 - i, False)
    for i in range(7):
        if not reserved[size - 1 - i][8]:
            set_mod(size - 1 - i, 8, False)

    # Reserve & place version info for version >= 7
    if version >= 7:
        vbits = _bch_version(version)
        for i in range(18):
            bit = bool((vbits >> i) & 1)
            r = i // 3
            c = size - 11 + (i % 3)
            set_mod(r, c, bit)
            set_mod(c, r, bit)

    return modules, reserved


def _apply_data(modules, reserved, data_bits):
    size = len(modules)
    idx = 0
    upward = True
    col = size - 1
    while col > 0:
        if col == 6:
            col -= 1
        row_range = range(size - 1, -1, -1) if upward else range(size)
        for r in row_range:
            for c in (col, col - 1):
                if not reserved[r][c]:
                    bit = data_bits[idx] if idx < len(data_bits) else 0
                    modules[r][c] = bool(bit)
                    idx += 1
        upward = not upward
        col -= 2


def _mask_fn(mask, r, c):
    if mask == 0:
        return (r + c) % 2 == 0
    if mask == 1:
        return r % 2 == 0
    if mask == 2:
        return c % 3 == 0
    if mask == 3:
        return (r + c) % 3 == 0
    if mask == 4:
        return (r // 2 + c // 3) % 2 == 0
    if mask == 5:
        return ((r * c) % 2 + (r * c) % 3) == 0
    if mask == 6:
        return (((r * c) % 2 + (r * c) % 3) % 2) == 0
    return (((r + c) % 2 + (r * c) % 3) % 2) == 0


def _write_format_bits(mat, mask):
    size = len(mat)
    # ECC Level M indicator is 0b00
    fmt = _bch_format((0b00 << 3) | mask)
    for i in range(15):
        bit = bool((fmt >> i) & 1)
        # First copy (around top-left finder)
        if i <= 5:
            mat[i][8] = bit
        elif i == 6:
            mat[7][8] = bit
        elif i == 7:
            mat[8][8] = bit
        elif i == 8:
            mat[8][7] = bit
        else:
            mat[8][14 - i] = bit
        # Second copy (bottom-left and top-right)
        if i <= 6:
            mat[8][size - 1 - i] = bit
        elif i == 7:
            mat[8][size - 8] = bit
        else:
            mat[size - 15 + i][8] = bit


def _penalty(mat):
    size = len(mat)
    score = 0

    # Rule 1: Runs of >= 5 same-color modules
    for r in range(size):
        run = 1
        for c in range(1, size):
            if mat[r][c] == mat[r][c - 1]:
                run += 1
            else:
                if run >= 5:
                    score += run - 2
                run = 1
        if run >= 5:
            score += run - 2

    for c in range(size):
        run = 1
        for r in range(1, size):
            if mat[r][c] == mat[r - 1][c]:
                run += 1
            else:
                if run >= 5:
                    score += run - 2
                run = 1
        if run >= 5:
            score += run - 2

    # Rule 2: 2x2 blocks
    for r in range(size - 1):
        for c in range(size - 1):
            v = mat[r][c]
            if v == mat[r][c + 1] == mat[r + 1][c] == mat[r + 1][c + 1]:
                score += 3

    # Rule 3: Finder-like patterns
    pat1 = [True, False, True, True, True, False, True, False, False, False, False]
    pat2 = list(reversed(pat1))
    for r in range(size):
        row = mat[r]
        for c in range(size - 10):
            seg = row[c:c + 11]
            if seg == pat1 or seg == pat2:
                score += 40
    for c in range(size):
        col = [mat[r][c] for r in range(size)]
        for r in range(size - 10):
            seg = col[r:r + 11]
            if seg == pat1 or seg == pat2:
                score += 40

    # Rule 4: Dark ratio
    dark = sum(1 for r in range(size) for c in range(size) if mat[r][c])
    pct = (dark * 100) // (size * size)
    score += (abs(pct - 50) // 5) * 10
    return score


def encode_qr_matrix(text):
    payload = text.encode("utf-8")
    version = _choose_version(len(payload))
    data_bits = _encode_data_codewords(payload, version)
    base, reserved = _make_base_matrix(version)
    _apply_data(base, reserved, data_bits)

    size = len(base)
    best_mat = None
    best_score = None
    for mask in range(8):
        cand = [row[:] for row in base]
        for r in range(size):
            for c in range(size):
                if not reserved[r][c] and _mask_fn(mask, r, c):
                    cand[r][c] = not cand[r][c]
        _write_format_bits(cand, mask)
        sc = _penalty(cand)
        if best_score is None or sc < best_score:
            best_score = sc
            best_mat = cand
    return best_mat


def qr_svg(text, box_size=8, quiet=3, fg="#142139", bg="#FFFFFF", title=None):
    mat = encode_qr_matrix(text)
    size = len(mat)
    dim = (size + quiet * 2) * box_size
    rects = []
    for r, row in enumerate(mat):
        c = 0
        while c < size:
            if row[c]:
                start = c
                while c < size and row[c]:
                    c += 1
                x = (start + quiet) * box_size
                y = (r + quiet) * box_size
                w = (c - start) * box_size
                rects.append(f'<rect x="{x}" y="{y}" width="{w}" height="{box_size}"/>')
            else:
                c += 1
    title_el = f"<title>{escape(title)}</title>" if title else ""
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {dim} {dim}" '
        f'width="{dim}" height="{dim}" role="img" shape-rendering="crispEdges">'
        f"{title_el}"
        f'<rect width="{dim}" height="{dim}" fill="{escape(bg)}"/>'
        f'<g fill="{escape(fg)}">{"".join(rects)}</g>'
        f"</svg>"
    )
