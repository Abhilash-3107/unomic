"""The parts of a bank line that has no parsed payee: who it names, and which words are only
about the way of paying."""
from __future__ import annotations

import re
from functools import lru_cache

from finance_copilot.parsers.bank_identity import is_branch_code, without_banks

# Words a bank prints about the way of paying. A line, or a merchant, made of nothing else
# names nobody, so it groups nothing.
WAY_OF_PAYING = frozenset("""
    ACCOUNT AC ACH ATM AUTO AUTOPAY BACS BANK BANKING BILL BY CARD CASH CHECK CHECKING CHEQUE CHQ CLEARING
    CONTACTLESS CR CREDIT CURRENT DD DEBIT DEPOSIT DIRECT DR ECOM ECS FASTER FROM IB IMPS INSTANT INTERNAL
    INWARD MANDATE MASTERCARD MERCHANT MOBILE NA NACH NEFT NETBANKING NONE NULL OF ON ONLINE ORDER OUTWARD OWN
    PAID PAY PAYMENT PERSON POS PURCHASE RECEIVED RECURRING REF REFERENCE RTGS SALE SAVINGS SELF SENT SEPA
    STANDING THE TO TRANSACTION TRANSFER TRF TFR TXN UNKNOWN UPI VIA VISA WIRE WITHDRAWAL XFER
    INDIVIDUAL N/A P2A P2M P2P
""".split())
# Cash and cheques have no payee to group by, wherever the machine or the branch is.
CASH_OR_CHEQUE = re.compile(
    r"(?<![A-Z])(ATM|ATW|NWD|CASHPOINT|CASH[ -]?(WITHDRAWAL|WDL|WD|DEPOSIT)|GELDAUTOMAT|BARGELD[A-Z]*|"
    r"RETRAIT|CAJERO|CHEQUE|CHQ|CHECK\s*#?\s*\d+)(?![A-Z])", re.IGNORECASE)
_MONTH = (r"(?:JAN(?:UARY)?|FEB(?:RUARY)?|MAR(?:CH)?|APR(?:IL)?|MAY|JUNE?|JULY?|AUG(?:UST)?|SEP(?:T(?:EMBER)?)?|"
          r"OCT(?:OBER)?|NOV(?:EMBER)?|DEC(?:EMBER)?)")
DATES = re.compile(
    r"\b\d{1,4}[./-]\d{1,2}[./-]\d{1,4}\b|\b\d{1,2}/\d{1,2}\b|\b\d{1,2}:\d{2}(?::\d{2})?\b|"
    rf"\b\d{{1,2}}[ -]?{_MONTH}(?:[ -]?\d{{2,4}})?\b|\b{_MONTH}[ -]?\d{{1,4}}\b", re.IGNORECASE)
BETWEEN_WORDS = re.compile(r"[\s/|\\,;:#*_()\[\]-]+")


def names_someone(words: list[str]) -> bool:
    return any(
        len(word) > 1 and any(c.isalpha() for c in word) and word.upper().strip(".") not in WAY_OF_PAYING
        for word in words
    )


_BETWEEN_PARTS = re.compile(r"[/|:,;*-]")


def is_way_of_paying(word: str) -> bool:
    return word.upper().strip(".") in WAY_OF_PAYING


def printed_parts(raw_description: str | None) -> list[list[str]]:
    """The words of each part of a line with no payee key, in order: a bank prints who it is
    from and with, the banks and a note between marks. Dates and references are left out.
    There is none for cash or a cheque."""
    raw = raw_description or ""
    if CASH_OR_CHEQUE.search(raw):
        return []
    return [[w for w in part.split() if sum(c.isdigit() for c in w) < 3]
            for part in _BETWEEN_PARTS.split(DATES.sub(" ", raw))]


def may_be_someone(words: list[str]) -> bool:
    """Whether a part is more than a bank, a way of paying or a reference, however short."""
    return names_someone(without_banks(words))


def line_parts(raw_description: str | None) -> list[list[str]]:
    """The printed_parts that may be somebody."""
    return [words for words in printed_parts(raw_description) if may_be_someone(words)]


def says_something(words: list[str]) -> bool:
    """Whether a part holds any word but a way of paying, a reference or a branch code: a
    bank's written name does."""
    return names_someone([w for w in words if not is_branch_code(w)])


@lru_cache(maxsize=100_000)
def name_in_line(raw_description: str | None) -> str | None:
    """Who a line with no payee key is with, as printed: the first it names, without the
    words about the way of paying around it. None when it names nobody."""
    for words in line_parts(raw_description):
        while is_way_of_paying(words[0]):
            words = words[1:]
        while is_way_of_paying(words[-1]):
            words = words[:-1]
        return " ".join(words)
    return None
