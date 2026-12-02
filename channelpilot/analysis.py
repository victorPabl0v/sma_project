"""Explainable, dependency-free retrieval and empirical forecast helpers.

This prototype deliberately uses inspectable lexical and image-color features. It
is not a trained popularity model and does not infer image semantics.
"""
from __future__ import annotations

import math
import re
import statistics
from collections import Counter
from typing import Any

STOPWORDS = set("""
а без более бы быть в вам вас весь во вот все всего вы где да даже для до его ее если есть еще же за здесь и из или им их к как ко когда кто ли либо мне может мы на над наш не него нее нет ни них но ну о об один она они оно от по под при с со так такой там те тем то того тоже той только том ты у уже что чтобы эта эти это я
the a an and are as at be been but by for from had has have he her hers him his i if in into is it its me my of on or our she that the their them then there this to was we were will with you your
""".split())
TOKEN_RE = re.compile(r"[\w']+", re.UNICODE)


def tokens(text: str) -> list[str]:
    return [t.lower().strip("'") for t in TOKEN_RE.findall(text or "") if len(t.strip("'")) > 1 and t.lower() not in STOPWORDS]


def _idf(documents: list[str]) -> dict[str, float]:
    df: Counter[str] = Counter()
    for document in documents:
        df.update(set(tokens(document)))
    total = max(1, len(documents))
    return {term: math.log(1 + (total + 1) / (count + 1)) for term, count in df.items()}


def _vector(text: str, idf: dict[str, float]) -> dict[str, float]:
    counts = Counter(tokens(text))
    raw = {term: count * idf.get(term, 1.0) for term, count in counts.items()}
    norm = math.sqrt(sum(weight * weight for weight in raw.values())) or 1.0
    return {term: weight / norm for term, weight in raw.items()}


def _cosine(left: dict[str, float], right: dict[str, float]) -> float:
    if len(left) > len(right):
        left, right = right, left
    return max(0.0, sum(weight * right.get(term, 0.0) for term, weight in left.items()))


def text_similarities(query: str, posts: list[dict[str, Any]]) -> list[tuple[dict[str, Any], float]]:
    corpus = [" ".join((str(post.get("text") or ""), str(post.get("topic") or ""), str(post.get("media_description") or ""))) for post in posts]
    query_text = query or ""
    idf = _idf(corpus + [query_text])
    query_vector = _vector(query_text, idf)
    results = []
    for post, content in zip(posts, corpus):
        if not content.strip():
            continue
        score = _cosine(query_vector, _vector(content, idf))
        results.append((post, score))
    return sorted(results, key=lambda pair: pair[1], reverse=True)


def _histogram_similarity(left: Any, right: Any) -> float | None:
    if not isinstance(left, dict) or not isinstance(right, dict):
        return None
    a, b = left.get("histogram"), right.get("histogram")
    if not isinstance(a, list) or not isinstance(b, list) or len(a) != len(b) or not a:
        return None
    try:
        dot = sum(float(x) * float(y) for x, y in zip(a, b))
        norm_a = math.sqrt(sum(float(x) ** 2 for x in a))
        norm_b = math.sqrt(sum(float(y) ** 2 for y in b))
        if not norm_a or not norm_b:
            return 0.0
        return max(0.0, min(1.0, dot / (norm_a * norm_b)))
    except (TypeError, ValueError):
        return None


def _median(values: list[float]) -> float | None:
    return float(statistics.median(values)) if values else None


def _quantile(values: list[float], q: float) -> float | None:
    if not values:
        return None
    ordered = sorted(values)
    if len(ordered) == 1:
        return float(ordered[0])
    point = (len(ordered) - 1) * q
    lower = math.floor(point)
    upper = math.ceil(point)
    if lower == upper:
        return float(ordered[lower])
    return float(ordered[lower] * (upper - point) + ordered[upper] * (point - lower))


def _same_window(post: dict[str, Any], window: float | None) -> bool:
    stored = post.get("observation_window_hours")
    if window is None or stored is None:
        return False
    try:
        return math.isclose(float(stored), float(window), rel_tol=0.0, abs_tol=0.01)
    except (TypeError, ValueError):
        return False


def _image_match(query_features: Any, post_features: Any) -> float | None:
    return _histogram_similarity(query_features, post_features)


def _build_similars(
    draft_text: str,
    posts: list[dict[str, Any]],
    image_features: Any,
) -> list[dict[str, Any]]:
    ranked = text_similarities(draft_text, posts)
    output = []
    for post, text_score in ranked:
        visual_score = _image_match(image_features, post.get("image_features")) if image_features else None
        combined = 0.72 * text_score + 0.28 * visual_score if visual_score is not None else text_score
        output.append({
            "id": post.get("id"), "external_id": post.get("external_id"),
            "text": post.get("text", ""), "topic": post.get("topic", ""),
            "published_at": post.get("published_at", ""),
            "media_name": post.get("media_name", ""),
            "media_path": post.get("media_path", ""),
            "media_description": post.get("media_description", ""),
            "views": post.get("views"), "reactions": post.get("reactions"),
            "comments": post.get("comments"), "forwards": post.get("forwards"),
            "metrics_at": post.get("metrics_at", ""),
            "observation_window_hours": post.get("observation_window_hours"),
            "text_similarity": round(text_score, 4),
            "image_color_similarity": round(visual_score, 4) if visual_score is not None else None,
            "similarity": round(combined, 4),
        })
    output.sort(key=lambda post: post["similarity"], reverse=True)
    return output[:6]


def _forecast(
    draft_text: str,
    target_channel: dict[str, Any],
    all_posts: list[dict[str, Any]],
    all_channels: list[dict[str, Any]],
    window: float | None,
    query_features: Any,
) -> dict[str, Any]:
    channel_id = target_channel["id"]
    comparable = [
        post for post in all_posts
        if post.get("channel_id") == channel_id and post.get("views") is not None and _same_window(post, window)
    ]
    if comparable:
        baseline = _median([float(post["views"]) for post in comparable])
        ranked = _build_similars(draft_text, comparable, query_features)
        top = [post for post in ranked if post["similarity"] > 0][:8]
        if not top:
            top = comparable[-8:]
            weights = [1.0] * len(top)
            method = "историческая медиана: текстовых совпадений недостаточно"
        else:
            weights = [max(0.05, float(post["similarity"])) ** 2 for post in top]
            method = "взвешенная оценка по похожим публикациям канала"
        actuals = [float(post["views"]) for post in top if post.get("views") is not None]
        weights = weights[:len(actuals)]
        if not weights or len(weights) != len(actuals):
            weights = [1.0] * len(actuals)
        expected = sum(value * weight for value, weight in zip(actuals, weights)) / sum(weights) if actuals else baseline
        p_outperform = sum(weight for value, weight in zip(actuals, weights) if value > baseline) / sum(weights) if actuals and sum(weights) else 0.5
        mode = "channel_history"
        reference = "медиана публикаций этого канала с таким же окном наблюдения"
        audience = target_channel.get("audience_size")
        normalized = expected / float(audience) if audience and float(audience) > 0 else None
        metrics = {
            "expected_reach": round(expected), "probability_above_baseline": round(p_outperform, 4),
            "baseline_reach": round(baseline) if baseline is not None else None,
            "uncertainty_low": round(_quantile(actuals, 0.25)) if actuals else None,
            "uncertainty_high": round(_quantile(actuals, 0.75)) if actuals else None,
            "sample_size": len(comparable), "forecast_sample_size": len(actuals),
            "expected_reach_rate": round(normalized, 6) if normalized is not None else None,
            "method": method, "reference": reference, "mode": mode,
            "image_features_used": sum(1 for post in top if post.get("image_color_similarity") is not None),
        }
        if len(comparable) == 1:
            metrics["caveat"] = "Есть только одна публикация с сопоставимыми метриками; диапазон неопределенности неустойчив."
        return metrics

    audience = target_channel.get("audience_size")
    cross = []
    for post in all_posts:
        other_channel = next((item for item in all_channels if item["id"] == post.get("channel_id")), None)
        size = (other_channel or {}).get("audience_size")
        if post.get("channel_id") == channel_id or post.get("views") is None or not _same_window(post, window):
            continue
        if not size or float(size) <= 0:
            continue
        cross.append((post, float(post["views"]) / float(size)))
    if not cross or not audience or float(audience) <= 0:
        return {
            "expected_reach": None, "probability_above_baseline": None, "baseline_reach": None,
            "sample_size": 0, "forecast_sample_size": 0, "mode": "unavailable",
            "method": "прогноз не рассчитан", "reference": "нет сопоставимых метрик",
            "caveat": "Для прогноза нужны метрики за выбранное окно; для холодного старта также нужен размер аудитории канала и сопоставимая история других каналов.",
        }
    cross_posts = [item[0] for item in cross]
    ranked = _build_similars(draft_text, cross_posts, query_features)
    rates_by_id = {post.get("id"): rate for post, rate in cross}
    similar = [post for post in ranked if post["similarity"] > 0][:8]
    if not similar:
        selected = cross[-8:]
        rates = [rate for _, rate in selected]
        weights = [1.0] * len(rates)
    else:
        rates = [rates_by_id[post.get("id")] for post in similar]
        weights = [max(0.05, float(post["similarity"])) ** 2 for post in similar]
    baseline_rate = _median([rate for _, rate in cross])
    expected_rate = sum(rate * weight for rate, weight in zip(rates, weights)) / sum(weights) if weights else baseline_rate
    p_outperform = sum(weight for rate, weight in zip(rates, weights) if rate > baseline_rate) / sum(weights) if weights else 0.5
    return {
        "expected_reach": round(expected_rate * float(audience)),
        "probability_above_baseline": round(p_outperform, 4),
        "baseline_reach": round(baseline_rate * float(audience)),
        "uncertainty_low": round(_quantile(rates, 0.25) * float(audience)) if rates else None,
        "uncertainty_high": round(_quantile(rates, 0.75) * float(audience)) if rates else None,
        "expected_reach_rate": round(expected_rate, 6),
        "sample_size": len(cross), "forecast_sample_size": len(rates),
        "mode": "cold_start", "method": "оценка по похожим публикациям других каналов, нормированным на размер аудитории",
        "reference": "межканальный ориентир; это не личная базовая линия канала",
        "image_features_used": sum(1 for post in similar if post.get("image_color_similarity") is not None),
        "caveat": "Холодный старт: результат менее персонализирован и не является прогнозом по собственной истории канала.",
    }


def _recommendations(
    draft_text: str,
    topic: str,
    channel: dict[str, Any],
    history: list[dict[str, Any]],
    similar: list[dict[str, Any]],
    media_description: str,
    image_features: Any,
    has_image: bool,
) -> list[dict[str, str]]:
    recommendations: list[dict[str, str]] = []
    cleaned = (draft_text or "").strip()
    word_list = tokens(cleaned)
    word_count = len(word_list)
    source = "эвристика прототипа"

    if not cleaned:
        recommendations.append({"type": "text", "title": "Добавьте текст черновика", "detail": "Без текста нельзя оценить ясность, тему и сходство с историей канала.", "basis": source})
    elif len(cleaned) < 80:
        recommendations.append({"type": "text", "title": "Проверьте, достаточно ли контекста", "detail": "Черновик короткий. Если аудитории нужны вводные, добавьте их до основного тезиса.", "basis": source})
    elif len(cleaned) > 1800:
        recommendations.append({"type": "text", "title": "Проверьте длину и структуру", "detail": "Текст длинный. Разбейте его на смысловые части и вынесите главный тезис ближе к началу.", "basis": source})

    sentence_count = len([part for part in re.split(r"[.!?…]+", cleaned) if part.strip()])
    if word_count >= 20 and sentence_count <= 1:
        recommendations.append({"type": "clarity", "title": "Разделите длинную фразу", "detail": "В черновике одна длинная фраза. Несколько коротких предложений могут облегчить чтение.", "basis": source})
    if cleaned and len(re.findall(r"\b[A-ZА-ЯЁ]{4,}\b", cleaned)) >= 2:
        recommendations.append({"type": "tone", "title": "Проверьте выделение заглавными буквами", "detail": "Несколько слов написаны полностью заглавными буквами; убедитесь, что это соответствует тону канала.", "basis": source})

    if topic:
        topic_terms = set(tokens(topic))
        recent_topics = [str(post.get("topic") or "") for post in history[:12] if post.get("topic")]
        overlap = [old for old in recent_topics if topic_terms and topic_terms.intersection(tokens(old))]
        if overlap:
            recommendations.append({"type": "topic", "title": "Проверьте повтор темы", "detail": f"Похожая тема встречалась в недавней истории ({overlap[0]}). Решите, добавляет ли черновик новый ракурс.", "basis": "темы последних публикаций канала"})

    if similar:
        best = similar[0]
        if best["similarity"] >= 0.22:
            title = best.get("topic") or best.get("published_at") or "публикация из истории"
            recommendations.append({"type": "topic", "title": "Сверьте с близкой публикацией", "detail": f"Самый похожий пример: «{title}» (текстовое сходство {best['text_similarity']:.0%}). Проверьте, не повторяется ли основной тезис.", "basis": "поиск по истории этого канала"})

    if history:
        lengths = [len(str(post.get("text") or "")) for post in history if str(post.get("text") or "").strip()]
        if lengths and cleaned:
            typical = statistics.median(lengths)
            if typical > 0 and (len(cleaned) > typical * 2.2 or len(cleaned) < typical * 0.45):
                direction = "длиннее" if len(cleaned) > typical else "короче"
                recommendations.append({"type": "style", "title": "Сверьте длину с привычным форматом канала", "detail": f"Черновик заметно {direction} медианной длины текстов в истории ({int(typical)} символов). Это может быть осознанным выбором.", "basis": f"{len(lengths)} публикаций канала"})

    if channel.get("style_notes"):
        recommendations.append({"type": "style", "title": "Учтите редакторские предпочтения", "detail": f"Для канала задан ориентир: {channel['style_notes']}", "basis": "профиль канала"})

    if has_image:
        if isinstance(image_features, dict):
            ratio = image_features.get("aspect_ratio")
            brightness = image_features.get("brightness")
            richness = image_features.get("color_richness")
            if isinstance(ratio, (int, float)) and (ratio > 2.15 or ratio < 0.5):
                recommendations.append({"type": "visual", "title": "Проверьте кадрирование", "detail": "Соотношение сторон сильно вытянуто; проверьте, как изображение выглядит в превью Telegram.", "basis": "геометрия изображения"})
            if isinstance(brightness, (int, float)) and brightness < 0.22:
                recommendations.append({"type": "visual", "title": "Проверьте читаемость темного изображения", "detail": "Средняя яркость низкая. Убедитесь, что важные детали видны на экране телефона.", "basis": "средняя яркость пикселей"})
            if isinstance(richness, (int, float)) and richness < 0.12:
                recommendations.append({"type": "visual", "title": "Проверьте контраст деталей", "detail": "Цветовое распределение малоразнообразно; проверьте, не теряются ли важные элементы.", "basis": "разнообразие цветовой гистограммы"})
        if media_description.strip():
            description_similarity = text_similarities(draft_text, [{"text": media_description, "topic": "", "media_description": ""}])[0][1] if cleaned else 0
            if description_similarity < 0.04:
                recommendations.append({"type": "visual", "title": "Сверьте изображение с тезисом", "detail": "Введенное вами описание изображения мало пересекается с текстом. Проверьте, усиливает ли визуал основной тезис.", "basis": "ручное описание изображения и текст черновика"})
            else:
                recommendations.append({"type": "visual", "title": "Описание визуала связано с текстом", "detail": "В описании изображения и черновике есть общие слова; это лексическая подсказка, а не семантическая проверка.", "basis": "ручное описание изображения"})
        else:
            recommendations.append({"type": "visual", "title": "Проверьте смысловое соответствие визуала вручную", "detail": "Прототип измеряет геометрию и цвета, но не распознает объекты и смысл изображения. Можно добавить описание, чтобы сравнить его с текстом.", "basis": "ограничение локального прототипа"})
    else:
        recommendations.append({"type": "visual", "title": "Добавьте изображение, если оно важно для публикации", "detail": "Без изображения можно оценить только текст. Визуальная часть анализа недоступна.", "basis": source})

    if not recommendations:
        recommendations.append({"type": "note", "title": "Явных эвристических сигналов не найдено", "detail": "Это не подтверждает качество черновика; рекомендации прототипа основаны на простых правилах и не заменяют редакторскую оценку.", "basis": source})
    return recommendations


def analyze_draft(
    channel: dict[str, Any],
    all_posts: list[dict[str, Any]],
    all_channels: list[dict[str, Any]],
    draft_text: str,
    topic: str = "",
    media_description: str = "",
    image_features: Any = None,
    has_image: bool = False,
    requested_window: float | None = None,
) -> dict[str, Any]:
    window = requested_window or channel.get("observation_window_hours")
    if window is None:
        available = sorted({
            float(post["observation_window_hours"]) for post in all_posts
            if post.get("channel_id") == channel["id"] and post.get("observation_window_hours") is not None
            and post.get("views") is not None
        })
        if len(available) == 1:
            window = available[0]
    channel_posts = [post for post in all_posts if post.get("channel_id") == channel["id"]]
    combined_text = " ".join(part for part in (draft_text, topic, media_description) if part)
    retrieval_posts = channel_posts
    ranked = _build_similars(combined_text, retrieval_posts, image_features)
    # The media description belongs to the draft, not to the stored historical post.
    recommendations = _recommendations(
        draft_text, topic, channel, channel_posts, ranked, media_description, image_features, has_image
    )
    forecast = _forecast(combined_text, channel, all_posts, all_channels, window, image_features)
    return {
        "channel_id": channel["id"],
        "window_hours": window,
        "similar_posts": ranked,
        "recommendations": recommendations,
        "forecast": forecast,
        "model": {
            "name": "ChannelPilot local empirical prototype",
            "version": "0.1.0",
            "retrieval": "TF-IDF lexical similarity; optional 64-bin RGB color histogram",
            "forecast": "comparable-window empirical median and similarity-weighted historical sample",
            "visual_semantics": "not available; image feature similarity measures color distribution only",
        },
    }
