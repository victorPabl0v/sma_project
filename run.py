#!/usr/bin/env python3
"""Start the local ChannelPilot prototype."""
from __future__ import annotations

import argparse
import os
from pathlib import Path


def main() -> None:
    parser = argparse.ArgumentParser(description="Локальный прототип ChannelPilot")
    parser.add_argument("--host", default="127.0.0.1", help="Адрес прослушивания (по умолчанию только localhost)")
    parser.add_argument("--port", type=int, default=8765, help="Порт веб-интерфейса")
    parser.add_argument("--data-dir", help="Папка локальной базы и загруженных изображений")
    parser.add_argument("--demo", action="store_true", help="Открыть два заполненных демо-канала в отдельной базе")
    args = parser.parse_args()
    if args.data_dir:
        os.environ["CHANNELPILOT_DATA_DIR"] = str(Path(args.data_dir).expanduser())
    elif args.demo:
        os.environ["CHANNELPILOT_DATA_DIR"] = str(Path(__file__).resolve().parents[2] / "work" / "channelpilot-demo")
    profiles = {}
    if args.demo:
        from channelpilot.demo import prepare_demo
        try:
            profiles = prepare_demo()
        except ValueError as error:
            parser.error(str(error))
    from channelpilot.server import serve
    serve(args.host, args.port, demo_profiles=profiles)


if __name__ == "__main__":
    main()
