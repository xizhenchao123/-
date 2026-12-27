# -*- coding: utf-8 -*-
"""
jd_backfill.py — 一次性历史回填（jd-backfill workflow 专用）
=========================================================
① 鸡蛋现货日度价：生意社口径，ak.futures_spot_price(date) 按日全品种查询后过滤 symbol==JD，
   日期范围 20240101~20261226（跳过周末），4 线程并发 + 单次重试，落 backfill/jd_spot_daily.csv。
   列：date(YYYYMMDD), spot_price(元/500kg), dominant_contract。节假日无数据自然缺席。
② 玉米主力连续 C0 / 豆粕主力连续 M0 全历史日线：ak.futures_main_sina(symbol)，
   落 backfill/c0_daily.csv、backfill/m0_daily.csv（列与源一致，日期>=20230101）。

容错：内部 32 分钟截止（先于 workflow 45 分钟超时），截止后取消剩余请求、写出已完成部分。
原则：只落真实抓到的数据，不插值、不补造。
"""
import csv
import datetime
import os
import time
import warnings
from concurrent.futures import ThreadPoolExecutor, as_completed

import akshare as ak

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUTD = os.path.join(ROOT, "backfill")
os.makedirs(OUTD, exist_ok=True)

START = "20240101"
END = "20261226"
MAIN_MIN_DATE = "20230101"
DEADLINE = time.time() + 32 * 60

warnings.filterwarnings("ignore")


def business_days(start, end):
    d0 = datetime.datetime.strptime(start, "%Y%m%d").date()
    d1 = datetime.datetime.strptime(end, "%Y%m%d").date()
    days = []
    d = d0
    while d <= d1:
        if d.weekday() < 5:
            days.append(d.strftime("%Y%m%d"))
        d += datetime.timedelta(days=1)
    return days


def fetch_spot_day(ds):
    """单日现货：返回 (ds, spot_price|None, dominant_contract|'', status)"""
    last_err = ""
    for attempt in range(2):
        try:
            df = ak.futures_spot_price(ds)
            if df is None or len(df) == 0:
                return ds, None, "", "empty"
            jd = df[df["symbol"] == "JD"]
            if len(jd) == 0:
                return ds, None, "", "nojd"
            r = jd.iloc[0]
            sp = float(r["spot_price"])
            if sp != sp or sp <= 0:  # NaN 防御
                return ds, None, "", "badval"
            dom = str(r.get("dominant_contract") or "")
            return ds, sp, dom, "ok"
        except Exception as e:
            last_err = str(e)[:80]
            time.sleep(2)
    return ds, None, "", "err:" + last_err


def write_csv(path, header, rows):
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(header)
        w.writerows(rows)
    print("   💾 写出 %s（%d 行）" % (os.path.basename(path), len(rows)), flush=True)


def fetch_main(sym, path):
    """主力连续全历史日线（新浪源），列名与 akshare 返回一致"""
    df = ak.futures_main_sina(symbol=sym)
    cols = list(df.columns)
    print("   %s 列=%s 行=%d" % (sym, cols, len(df)), flush=True)
    date_col = "日期" if "日期" in cols else cols[0]
    rows = []
    for _, r in df.iterrows():
        d = str(r[date_col]).replace("-", "")
        if d >= MAIN_MIN_DATE:
            rows.append([str(r[c]) for c in cols])
    write_csv(path, cols, rows)


def spot_loop():
    days = business_days(START, END)
    stats = {"ok": 0, "empty": 0, "nojd": 0, "badval": 0, "err": 0}
    rows = {}
    t0 = time.time()
    ex = ThreadPoolExecutor(max_workers=4)
    futs = {ex.submit(fetch_spot_day, d): d for d in days}
    done = 0
    try:
        for fu in as_completed(futs, timeout=30 * 60):
            done += 1
            if done % 100 == 0:
                print("   spot %d/%d ok=%d 用时%d秒" % (done, len(days), stats["ok"], int(time.time() - t0)), flush=True)
            try:
                ds, sp, dom, st = fu.result()
            except Exception as e:
                stats["err"] += 1
                continue
            key = st.split(":")[0]
            stats[key] = stats.get(key, 0) + 1
            if st == "ok" and sp:
                rows[ds] = (ds, sp, dom)
            if time.time() > DEADLINE:
                print("   ⏰ 内部截止，不再处理剩余结果", flush=True)
                break
    except TimeoutError:
        print("   ⏰ as_completed 超时", flush=True)
    finally:
        ex.shutdown(wait=False, cancel_futures=True)
    out = [rows[k] for k in sorted(rows)]
    write_csv(os.path.join(OUTD, "jd_spot_daily.csv"), ["date", "spot_price", "dominant_contract"], out)
    print("   spot 统计 %s 历时%d秒" % (stats, int(time.time() - t0)), flush=True)
    return stats


def main():
    t0 = time.time()
    print("☁️ [jd-backfill] 回填主力连续日线 C0/M0 ...", flush=True)
    for sym, name in (("C0", "c0_daily.csv"), ("M0", "m0_daily.csv")):
        try:
            fetch_main(sym, os.path.join(OUTD, name))
        except Exception as e:
            print("   ⚠️ %s 抓取失败: %s" % (sym, e), flush=True)
    print("☁️ [jd-backfill] 回填鸡蛋现货日度 %s~%s ..." % (START, END), flush=True)
    stats = spot_loop()
    if stats["ok"] == 0:
        print("❌ 现货 0 条，视为失败", flush=True)
        sys.exit(1)
    print("DONE_BACKFILL 历时%d秒" % int(time.time() - t0), flush=True)


if __name__ == "__main__":
    main()
