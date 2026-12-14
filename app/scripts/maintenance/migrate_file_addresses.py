"""Brings User Files from before folders and addresses up to date.

Folders: each chat with files in the library gets its folder recorded, so it
stays listed like one the user made.

Addresses: records the answer's address on files saved from a chat before
files kept it. Each file's run is looked up in its chat (or, if that chat is gone,
the first chat that has the run). Files already holding an address, uploads,
and files whose run can't be found are left as they are, so running it again
is harmless.

    python -m app.scripts.maintenance.migrate_file_addresses [--dry-run]

Run it with the app closed, from the repo root, with the app's Python.
"""
from __future__ import annotations

import argparse

from app.services import chat_store, library


def build_chat_folders(dry_run: bool = False) -> int:
    """Records a folder for each chat that has files here. Returns how many were new."""
    db = library._db()
    known = set(library.made_folders())
    added = 0
    for entry in library.list_files():
        folder = entry["folder"]
        if not entry["chat_title"] or folder != entry["chat_title"] or folder in known:
            continue
        known.add(folder)
        print(f"  folder: {folder}")
        if not dry_run:
            library._remember_folder(folder)
        added += 1
    if not dry_run:
        db.commit()
    return added


def migrate(dry_run: bool = False) -> tuple[int, int]:
    """Returns (files given an address, files whose run wasn't found)."""
    db = library._db()
    rows = db.execute(
        "SELECT name, chat_id, task_id FROM files"
        " WHERE source = ? AND task_id IS NOT NULL AND address IS NULL",
        (library.SOURCE_CHAT,),
    ).fetchall()
    updated = 0
    missing = 0
    for row in rows:
        address = None
        if row["chat_id"]:
            address = chat_store.output_address(row["chat_id"], row["task_id"])
        if address is None:
            address = chat_store.output_address(None, row["task_id"])
        if not library.is_address(address):
            missing += 1
            print(f"  no answer found for {row['name']}")
            continue
        print(f"  {row['name']}: {address}")
        if not dry_run:
            db.execute("UPDATE files SET address = ? WHERE name = ?", (address, row["name"]))
        updated += 1
    if not dry_run:
        db.commit()
    return updated, missing


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--dry-run", action="store_true", help="show what would change without saving it")
    args = parser.parse_args()
    verb = "Would record" if args.dry_run else "Recorded"
    folders = build_chat_folders(args.dry_run)
    print(f"{verb} {folders} chat folder(s).")
    updated, missing = migrate(args.dry_run)
    print(f"{verb} an address on {updated} file(s); {missing} file(s) had no answer to point to.")


if __name__ == "__main__":
    main()
