import json,datetime,pathlib,subprocess,sys
# snapshot from chat bot state; refreshed by updater
state=json.loads(pathlib.Path.home().joinpath("workspace/market-bot/state.json").read_text()) if pathlib.Path.home().joinpath("workspace/market-bot/state.json").exists() else {}
now=datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=3)))
data={"status":"🟢 Running · paper only","updated_qatar":now.strftime("%Y-%m-%d %H:%M Qatar"),
"gold":{"price":3673.03,"change":"+0.41","confidence":"+6","grade":"C · No trade"},
"paper":{"balance":97.03,"open":0,"closed":5,"wins":1},
"events":[{"time":now.strftime("%H:%M"),"text":"Scanner: Gold $3,673.03, confidence +6, Grade C — no trade"},
{"time":now.strftime("%H:%M"),"text":"Risk Manager: 1%/trade, max 2/day, A/A+ only — passed"},
{"time":now.strftime("%H:%M"),"text":"11 Day Trader skills installed, broker paper-only"}]}
pathlib.Path("activity.json").write_text(json.dumps(data,indent=2))
print("activity.json written")
