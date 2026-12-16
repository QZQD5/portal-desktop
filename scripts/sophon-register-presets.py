"""Run once in the Sophon v2 model directory before starting Talker."""
import json
import re
from pathlib import Path

names = sorted({path.stem for path in Path("voices").iterdir()
                if re.fullmatch(r"v_[a-z0-9_]{2,60}\.(wav|flac|pt)", path.name)})
if not names:
    raise SystemExit("No v_* references in voices/")
if "_apply_clone(self, None, flat, emb)" not in Path("plugins/sophon_stream_tts.py").read_text(encoding="utf-8"):
    raise SystemExit("Apply sophon-talker-presets.patch first")

path = Path("talker/config.json")
config = json.loads(path.read_text(encoding="utf-8"))
talker = config["talker_config"]
# CustomVoice checks this table before synthesis. The plugin replaces the
# reference row with the speaker vector at prefill, just as Live does.
for name in names:
    talker["spk_id"][name] = talker["spk_id"]["chelsie"]
    talker["spk_is_dialect"][name] = False
path.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"Registered {len(names)} Sophon preset voices")
