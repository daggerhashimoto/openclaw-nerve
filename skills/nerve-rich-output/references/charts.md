# Chart markers

`[chart:{...}]` markers draw below the message text once the reply has finished. Each marker is a single JSON object that starts with `[chart:{` and ends with `}]`. Several markers in one reply all draw. Nerve finds the closing `}]` by counting brackets, so nested arrays and brackets inside strings are fine.

A marker is dropped, and nothing is drawn, when the JSON does not parse, the `type` is not one of the six below, `tv` has no `symbol`, or any other type lacks a `data` object with an array `labels` and at least one array among `values`, `series` and `candles`. An incomplete marker (no closing `}]`) stays in the text as written.

Chart markers are read everywhere in a reply, including inside backticks and code blocks. To write one as literal text, break it (`[chart :`).

## Shapes

**bar, line, area, one series:**

```
[chart:{"type":"line","title":"Monthly revenue","data":{"labels":["Jan","Feb","Mar","Apr"],"values":[4200,5800,4900,7100]}}]
```

**bar, line, area, several series:**

```
[chart:{"type":"line","title":"Growth","data":{"labels":["Q1","Q2","Q3","Q4"],"series":[{"name":"Users","values":[100,250,480,720]},{"name":"Revenue","values":[10,35,90,180]}]}}]
```

`bar` with `series` draws grouped bars. `area` is `line` with a translucent fill. With several series, `line` and `area` draw every series, each in its own colour. A `line` or `area` title also shows the percentage change from the first to the last value (of the first series), so use them for values where that change means something.

**pie:** `labels` plus `values`. With `series` instead of `values` only the first series is used.

```
[chart:{"type":"pie","title":"Market share","data":{"labels":["Chrome","Safari","Firefox"],"values":[65,20,15]}}]
```

**candle:** `labels` plus `candles`, one `{open, high, low, close}` per label.

```
[chart:{"type":"candle","title":"BTC weekly","data":{"labels":["W1","W2","W3"],"candles":[{"open":42000,"high":44000,"low":41000,"close":43500},{"open":43500,"high":45000,"low":42500,"close":44800},{"open":44800,"high":46000,"low":43000,"close":43200}]}}]
```

**tv, a live ticker:** no `data`. `symbol` is `EXCHANGE:TICKER`; `interval` is optional.

```
[chart:{"type":"tv","symbol":"TVC:GOLD","interval":"W","title":"Gold weekly"}]
```

## TradingView symbols

| Asset | Symbol |
|---|---|
| Gold | `TVC:GOLD` |
| Silver | `TVC:SILVER` |
| Bitcoin | `BITSTAMP:BTCUSD` |
| Ethereum | `BITSTAMP:ETHUSD` |
| Apple | `NASDAQ:AAPL` |
| Tesla | `NYSE:TSLA` |
| EUR/USD | `FX:EURUSD` |
| S&P 500 | `SP:SPX` |
| US Dollar Index | `TVC:DXY` |
| Uranium | `NYMEX:UX1!` |

Intervals: `1` (one minute), `5`, `15`, `60`, `D` (daily), `W` (weekly, the default), `M` (monthly). A symbol TradingView does not know shows an error inside the widget, so use a symbol from the table or one you are sure of. The widget loads TradingView's script in the browser and is interactive.

## Tips

- Put the marker on its own line and say the point in text around it; the marker text is removed from what the operator reads.
- 3 to 12 data points. Short labels.
- Round values to what matters; the tooltip shows the number as given.
