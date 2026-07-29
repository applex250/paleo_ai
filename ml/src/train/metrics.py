# -*- coding: utf-8 -*-
from __future__ import annotations
import numpy as np


def pointwise_accuracy(y_true: np.ndarray, y_pred: np.ndarray) -> float:
    y_true = y_true.reshape(-1)
    y_pred = y_pred.reshape(-1)
    if len(y_true) == 0:
        return float("nan")
    return float((y_true == y_pred).mean())
