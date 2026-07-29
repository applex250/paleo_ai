# -*- coding: utf-8 -*-
from __future__ import annotations
from typing import List, Tuple
import numpy as np
import pandas as pd
from sklearn.preprocessing import StandardScaler


def fit_scaler(train_df: pd.DataFrame, x_cols: List[str]) -> StandardScaler:
    scaler = StandardScaler()
    scaler.fit(train_df[x_cols].astype(float).values)
    return scaler


def transform_df(df: pd.DataFrame, scaler: StandardScaler, x_cols: List[str]) -> pd.DataFrame:
    df = df.copy()
    df[x_cols] = scaler.transform(df[x_cols].astype(float).values)
    return df


def safe_nan_to_num(df: pd.DataFrame, x_cols: List[str], nan: float, posinf: float, neginf: float) -> pd.DataFrame:
    df = df.copy()
    df[x_cols] = np.nan_to_num(df[x_cols].values, nan=nan, posinf=posinf, neginf=neginf)
    return df
