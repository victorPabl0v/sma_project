"""Offline backtests for the empirical prototype (no training or external services)."""
from __future__ import annotations

import argparse
import json
import math
import statistics
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any

from . import analysis, storage


def _timestamp(value: Any) -> float | None:
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return parsed.timestamp()
    except (TypeError, ValueError, OverflowError):
        return None


def _median(values: list[float]) -> float | None:
    return float(statistics.median(values)) if values else None


def _rank(values: list[float]) -> list[float]:
    ordered = sorted((value, index) for index, value in enumerate(values))
    ranks = [0.0] * len(values)
    cursor = 0
    while cursor < len(ordered):
        end = cursor + 1
        while end < len(ordered) and ordered[end][0] == ordered[cursor][0]:
            end += 1
        average = (cursor + 1 + end) / 2
        for _, index in ordered[cursor:end]:
            ranks[index] = average
        cursor = end
    return ranks


def _spearman(actual: list[float], predicted: list[float]) -> float | None:
    if len(actual) < 2:
        return None
    x, y = _rank(actual), _rank(predicted)
    mx, my = statistics.mean(x), statistics.mean(y)
    numerator = sum((a - mx) * (b - my) for a, b in zip(x, y))
    denominator = math.sqrt(sum((a - mx) ** 2 for a in x) * sum((b - my) ** 2 for b in y))
    return numerator / denominator if denominator else None


def _prediction(query: dict[str, Any], train: list[dict[str, Any]], baseline: float, multimodal: bool) -> tuple[float, float, bool]:
    if not train:
        return baseline, 0.5, False
    query_text = " ".join((str(query.get("text") or ""), str(query.get("topic") or ""), str(query.get("media_description") or "")))
    ranked = analysis.text_similarities(query_text, train)
    rows = []
    visual_used = False
    for post, text_score in ranked:
        visual_score = analysis._histogram_similarity(query.get("image_features"), post.get("image_features")) if multimodal else None
        if visual_score is not None:
            score = 0.72 * text_score + 0.28 * visual_score
            visual_used = True
        else:
            score = text_score
        rows.append((post, score))
    rows.sort(key=lambda pair: pair[1], reverse=True)
    selected = [(post, score) for post, score in rows if score > 0][:8]
    if not selected:
        return baseline, 0.5, visual_used
    weights = [max(0.05, score) ** 2 for _, score in selected]
    views = [float(post["views"]) for post, _ in selected if post.get("views") is not None]
    weights = weights[:len(views)]
    if len(weights) != len(views) or not weights:
        return baseline, 0.5, visual_used
    total_weight = sum(weights)
    expected = sum(view * weight for view, weight in zip(views, weights)) / total_weight
    probability = sum(weight for view, weight in zip(views, weights) if view > baseline) / total_weight
    return expected, probability, visual_used


def _metrics(records: list[dict[str, Any]], actual_key: str = "actual", prediction_key: str = "predicted", probability_key: str = "probability", outcome_key: str = "outcome") -> dict[str, Any]:
    if not records:
        return {"n": 0, "mae": None, "spearman_mean_by_group": None, "brier": None}
    errors = [abs(float(row[actual_key]) - float(row[prediction_key])) for row in records]
    brier = statistics.mean((float(row[probability_key]) - float(row[outcome_key])) ** 2 for row in records)
    by_group: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for row in records:
        by_group[str(row.get("group", "all"))].append(row)
    correlations = []
    for values in by_group.values():
        corr = _spearman([float(item[actual_key]) for item in values], [float(item[prediction_key]) for item in values])
        if corr is not None:
            correlations.append((corr, len(values)))
    correlation = sum(value * count for value, count in correlations) / sum(count for _, count in correlations) if correlations else None
    return {
        "n": len(records),
        "mae": round(statistics.mean(errors), 4),
        "spearman_mean_by_group": round(correlation, 4) if correlation is not None else None,
        "brier": round(brier, 4),
    }


def chronological_evaluation(posts: list[dict[str, Any]], fraction: float) -> dict[str, Any]:
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for post in posts:
        grouped[str(post["channel_id"])].append(post)
    outcomes: dict[str, list[dict[str, Any]]] = {name: [] for name in ("historical", "text_only", "multimodal")}
    skipped = 0
    visual_cases = 0
    for channel_id, channel_posts in grouped.items():
        channel_posts.sort(key=lambda post: (_timestamp(post.get("published_at")) or 0, int(post.get("id") or 0)))
        if len(channel_posts) < 3:
            skipped += len(channel_posts)
            continue
        split = max(2, min(len(channel_posts) - 1, int(len(channel_posts) * fraction)))
        train = channel_posts[:split]
        baseline = _median([float(post["views"]) for post in train])
        if baseline is None:
            skipped += len(channel_posts) - split
            continue
        for post in channel_posts[split:]:
            outcome = 1.0 if float(post["views"]) > baseline else 0.0
            outcomes["historical"].append({
                "group": channel_id, "actual": float(post["views"]), "predicted": baseline,
                "probability": 0.5, "outcome": outcome,
            })
            for model, multimodal in (("text_only", False), ("multimodal", True)):
                prediction, probability, visual_used = _prediction(post, train, baseline, multimodal)
                visual_cases += int(model == "multimodal" and visual_used)
                outcomes[model].append({
                    "group": channel_id, "actual": float(post["views"]), "predicted": prediction,
                    "probability": probability, "outcome": outcome,
                })
    return {
        "split": "chronological per channel",
        "train_fraction": fraction,
        "models": {name: _metrics(records) for name, records in outcomes.items()},
        "test_posts_with_image_features_used": visual_cases,
        "skipped_posts_due_to_short_history": skipped,
    }


def held_out_channel_evaluation(posts: list[dict[str, Any]], channels: list[dict[str, Any]]) -> dict[str, Any]:
    channel_map = {str(channel["id"]): channel for channel in channels}
    grouped: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for post in posts:
        grouped[str(post["channel_id"])].append(post)
    outcomes: dict[str, list[dict[str, Any]]] = {name: [] for name in ("cross_channel_historical", "cross_channel_text", "cross_channel_multimodal")}
    skipped = 0
    visual_cases = 0
    for held_out_id, held_out_posts in grouped.items():
        target_channel = channel_map.get(held_out_id) or {}
        audience = target_channel.get("audience_size")
        if len(held_out_posts) < 2 or not audience or float(audience) <= 0:
            skipped += len(held_out_posts)
            continue
        held_out_posts.sort(key=lambda post: (_timestamp(post.get("published_at")) or 0, int(post.get("id") or 0)))
        for post in held_out_posts:
            target_time = _timestamp(post.get("published_at"))
            if target_time is None:
                skipped += 1
                continue
            train: list[dict[str, Any]] = []
            train_rates: dict[int, float] = {}
            for candidate in posts:
                candidate_time = _timestamp(candidate.get("published_at"))
                if str(candidate["channel_id"]) == held_out_id or candidate_time is None or candidate_time > target_time:
                    continue
                channel = channel_map.get(str(candidate["channel_id"])) or {}
                size = channel.get("audience_size")
                if not size or float(size) <= 0:
                    continue
                train.append(candidate)
                train_rates[int(candidate["id"])] = float(candidate["views"]) / float(size)
            baseline_rate = _median(list(train_rates.values()))
            if not train or baseline_rate is None:
                skipped += 1
                continue
            actual_rate = float(post["views"]) / float(audience)
            outcome = 1.0 if actual_rate > baseline_rate else 0.0
            outcomes["cross_channel_historical"].append({
                "group": held_out_id, "actual": actual_rate, "predicted": baseline_rate,
                "probability": 0.5, "outcome": outcome,
            })
            for model, multimodal in (("cross_channel_text", False), ("cross_channel_multimodal", True)):
                # Predict normalized reach from other channels, then compare in normalized units.
                query = " ".join((str(post.get("text") or ""), str(post.get("topic") or ""), str(post.get("media_description") or "")))
                ranked = analysis.text_similarities(query, train)
                candidates = []
                visual_used = False
                for candidate, text_score in ranked:
                    visual_score = analysis._histogram_similarity(post.get("image_features"), candidate.get("image_features")) if multimodal else None
                    score = 0.72 * text_score + 0.28 * visual_score if visual_score is not None else text_score
                    visual_used = visual_used or visual_score is not None
                    candidates.append((candidate, score))
                candidates.sort(key=lambda row: row[1], reverse=True)
                selected = [(candidate, score) for candidate, score in candidates if score > 0][:8]
                if selected:
                    weights = [max(0.05, score) ** 2 for _, score in selected]
                    rates = [train_rates[int(candidate["id"])] for candidate, _ in selected]
                    predicted_rate = sum(rate * weight for rate, weight in zip(rates, weights)) / sum(weights)
                    probability = sum(weight for rate, weight in zip(rates, weights) if rate > baseline_rate) / sum(weights)
                else:
                    predicted_rate, probability = baseline_rate, 0.5
                outcomes[model].append({
                    "group": held_out_id, "actual": actual_rate, "predicted": predicted_rate,
                    "probability": probability, "outcome": outcome,
                })
                visual_cases += int(model == "cross_channel_multimodal" and visual_used)
    return {
        "split": "leave one channel out; audience-normalized",
        "models": {name: _metrics(records) for name, records in outcomes.items()},
        "test_posts_with_image_features_used": visual_cases,
        "skipped_posts_due_to_missing_audience_or_reference_history": skipped,
    }


def run_evaluation(window_hours: float | None = None, train_fraction: float = 0.8) -> dict[str, Any]:
    storage.init_store()
    posts = storage.get_posts()
    channels = storage.get_channels()
    channel_map = {channel["id"]: channel for channel in channels}
    eligible = [
        post for post in posts
        if post.get("views") is not None and post.get("text") and post.get("observation_window_hours") is not None
        and (window_hours is None or math.isclose(float(post["observation_window_hours"]), window_hours, abs_tol=0.01))
    ]
    windows = sorted({float(post["observation_window_hours"]) for post in eligible})
    selected_windows = [window_hours] if window_hours is not None else windows
    per_window = []
    for window in selected_windows:
        subset = [post for post in eligible if math.isclose(float(post["observation_window_hours"]), float(window), abs_tol=0.01)]
        per_window.append({
            "window_hours": window,
            "eligible_posts": len(subset),
            "eligible_channels": len({post["channel_id"] for post in subset}),
            "chronological": chronological_evaluation(subset, train_fraction),
            "held_out_channels": held_out_channel_evaluation(subset, channels),
        })
    return {
        "prototype": "ChannelPilot local empirical prototype 0.1",
        "warning": "Это backtest эвристических baseline-моделей, а не обучение или калибровка production-модели.",
        "metric_window_hours": window_hours,
        "available_windows": windows,
        "eligible_posts": len(eligible),
        "eligible_channels": len({post["channel_id"] for post in eligible}),
        "evaluations_by_window": per_window,
        "channel_profiles_with_audience": sum(1 for channel in channel_map.values() if channel.get("audience_size")),
        "recommendations": {
            "feedback_collected": sum(storage.get_feedback_summary(channel["id"])["total"] for channel in channels),
            "evaluation": "Редакторские рекомендации оцениваются отдельно через локальную обратную связь в интерфейсе; отдельная разметочная выборка пока не задана.",
        },
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Офлайн-сравнение baseline-моделей ChannelPilot")
    parser.add_argument("--window-hours", type=float, help="Оставить только метрики с указанным окном")
    parser.add_argument("--train-fraction", type=float, default=0.8, help="Доля ранней хронологической истории для обучения baseline (0.5–0.95)")
    args = parser.parse_args()
    if not 0.5 <= args.train_fraction <= 0.95:
        parser.error("--train-fraction должен быть в диапазоне 0.5–0.95")
    print(json.dumps(run_evaluation(args.window_hours, args.train_fraction), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
