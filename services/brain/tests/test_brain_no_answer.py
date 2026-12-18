import pytest
from tubelore_brain.answer import NO_ANSWER_TEXT, no_answer_text

SPANISH = "No encontré información sobre esto en este workspace."


@pytest.mark.parametrize(
    "question",
    [
        "porque putin es poderoso?",
        "¿qué dijo?",
        "¡hola!",
        "mañana",
        "que hablaron sobre el mercado",
        "cómo funciona",
        "dónde lo dijo",
        "de qué trata el video",
    ],
)
def test_spanish_questions(question):
    assert no_answer_text(question) == SPANISH


@pytest.mark.parametrize(
    "question",
    [
        "why is putin powerful?",
        "what did he say about the market?",
        "how does it work",
        "what is café",  # one accent, but two English function words
        "",
        "Putin",
    ],
)
def test_english_questions(question):
    assert no_answer_text(question) == NO_ANSWER_TEXT


def test_english_constant_unchanged():
    assert NO_ANSWER_TEXT == "I found no information about this in this workspace."
