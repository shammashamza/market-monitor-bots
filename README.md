# Market Monitor Bots

AI market monitor for **Gold (XAU/USD)**, **US100 (Nasdaq 100)** and the **S&P 500**.

- Live prices and technicals (15m / 1h / 4h EMA, RSI, MACD, ATR) via TradingView
- One confidence score per market (-100..100); signals trigger at ±45
- One graded quality setup per session (London & New York): entry, stop-loss
  (1.5×ATR), take-profit (2.5×ATR, 1.67 reward:risk), 1%-risk position size
- Grade C means no quality trade that session
- Paper trading only — virtual balance stored in the browser

## Run locally

Open `index.html` in a browser, or serve the folder:

```sh
python3 -m http.server 8000
```

## Disclaimer

Trading carries a high risk of loss. No bot can guarantee profit, and paper
performance does not guarantee future results. Educational tool only, not
financial advice. This site never asks for broker passwords or API keys.
