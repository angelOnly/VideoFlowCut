from pathlib import Path
import hashlib
import json
import sys


def main():
    if len(sys.argv) != 2:
        raise SystemExit("用法：python 合并日志.py 输出文件.jsonl")

    directory = Path(__file__).resolve().parent
    manifest = json.loads((directory / "分卷清单.json").read_text(encoding="utf-8"))
    output = Path(sys.argv[1])
    total_hash = hashlib.sha256()
    total_bytes = 0

    # 原样合并字节，保留原日志的换行、图像数据和加密字段。
    with output.open("xb") as target:
        for part in manifest["分卷"]:
            part_hash = hashlib.sha256()
            part_bytes = 0
            with (directory / part["文件"]).open("rb") as source:
                while chunk := source.read(1024 * 1024):
                    target.write(chunk)
                    part_hash.update(chunk)
                    total_hash.update(chunk)
                    part_bytes += len(chunk)
                    total_bytes += len(chunk)
            if part_hash.hexdigest() != part["SHA256"] or part_bytes != part["字节数"]:
                raise SystemExit(f"分卷校验失败：{part['文件']}；已生成文件不可用于复核")

    if total_hash.hexdigest() != manifest["SHA256"] or total_bytes != manifest["总字节数"]:
        raise SystemExit("合并后的总文件校验失败；已生成文件不可用于复核")
    print(f"合并成功：{output}；{total_bytes} 字节；SHA-256 {total_hash.hexdigest()}")


if __name__ == "__main__":
    main()
