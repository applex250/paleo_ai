# -*- coding: utf-8 -*-
from __future__ import annotations
from typing import Dict
import pandas as pd


def build_vocab_from_train(series: pd.Series) -> Dict[str, int]:
    uniq = sorted([str(x).strip() for x in series.astype(str).unique().tolist()])
    vocab = {"UNK": 0}
    for i, v in enumerate(uniq, start=1):
        vocab[v] = i
    return vocab


def map_text_to_id(df: pd.DataFrame, col: str, vocab: Dict[str, int], out_col: str) -> pd.DataFrame:
    df[out_col] = df[col].astype(str).map(lambda x: vocab.get(str(x).strip(), 0)).astype(int)
    return df
