"""Portable output filenames shared by downloads and folder exports."""

import re
import unicodedata


UNSAFE = re.compile(r'[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]')
DEVICE = re.compile(r"^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³]) *(?:\.|$)", re.I)


BRAND = re.compile(r"\s*-\s*AIsoundFix\s*$", re.I)


def export_stem(name):
    """Track title as a filename. A title that carried a parenthesised note,
    such as the "(1)" of a duplicate, loses the note and ends in "_beside"."""
    # An earlier export opened again must not keep the old brand suffix.
    title = BRAND.sub("", unicodedata.normalize("NFC", name or "track"))
    letters, openings = [], []
    for char in title:
        if char in "(（":
            openings.append(len(letters))
        elif char in ")）":
            # Erase a group's contents only once its closing parenthesis is found.
            if openings:
                del letters[openings.pop():]
        else:
            letters.append(char)
    remainder = "".join(letters)
    suffix = "_beside" if remainder != title else ""
    cleaned = " ".join(UNSAFE.sub("-", remainder).split()).strip(" .")
    # Leave room for the suffix, collision numbers and extension on common filesystems.
    cleaned = cleaned.encode("utf-8")[:200].decode("utf-8", errors="ignore").rstrip(" .") or "track"
    stem = cleaned + suffix
    return "_" + stem if DEVICE.match(stem) else stem


def unique_filename(filename, used):
    stem, ext = filename.rsplit(".", 1)
    candidate = filename
    number = 1
    while unicodedata.normalize("NFC", candidate).casefold() in used:
        number += 1
        candidate = f"{stem}_{number}.{ext}"
    used.add(unicodedata.normalize("NFC", candidate).casefold())
    return candidate
