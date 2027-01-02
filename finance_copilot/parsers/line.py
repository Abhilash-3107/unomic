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


# Printed before a name, and no part of it. "Sri" is a first name too, so it is one only
# when a whole name follows.
_TITLES = frozenset({"mr", "mrs", "ms", "miss", "dr", "shri", "smt"})
_TITLE_OR_NAME = "sri"


def without_title(words: list[str]) -> list[str]:
    while words:
        first = words[0].strip(".").casefold()
        if first not in _TITLES and not (first == _TITLE_OR_NAME and len(words) > 2):
            break
        words = words[1:]
    return words


# A bank's own codes and words for a kind of transfer, and the label it prints before a note.
_CODES = frozenset("""
    BIL CMS EBANK FT FUND FUNDS IBFT IFN IFT INB INF INFT INET LITE LOAD MB MMT MOB NB NETBANK REMARKS
    TOPUP TPFT TPT UTR VPS WALLET
""".split())
# Common words of a note, hardly ever in a name. They do two things for payee_in_line: a name
# beside such a note is still the only one in its line ("TARINI KULKARNI/RENT"), and a note of
# two words in capitals is not a name itself ("HOUSE RENT"). The list cannot be complete, and
# need not be: beside a name, a note it lacks only means that nobody is asked about.
_NOTES = frozenset("""
    ADVANCE AGAINST AND ANNUAL APARTMENT BALANCE BDAY BIKE BIRTHDAY BOOK BOOKING BOOKS BUILDING CAR CHARGES CLASS
    CLEANING COURSE DINNER DONATION DRIVER DUE DUES ELECTRICITY EMI EXPENSE EXPENSES FAMILY FEE FEES FINAL FIRST FLAT
    FOOD FOR FRIEND FULL FURNITURE GARDEN GAS GIFT GOODS GROCERIES GROCERY GST HAPPY HELP HOME HOSPITAL HOUSE
    INSTALLMENT INSTALMENT INTEREST INTERNET INVESTMENT INVOICE JOB LAND LAST LOAN LUNCH MAID MAINTENANCE MARRIAGE
    MATERIAL MEDICAL MEDICINE MILK MONTH MONTHLY MONTHS MY NEW NEXT OFFICE PAINTING PARTY PENDING PERSONAL PLOT
    PROPERTY RECHARGE REFUND REIMBURSEMENT RENT REPAIR RETURN ROOM SALARY SCHOOL SECOND SECURITY SERVICE SERVICES
    SETTLEMENT SHARE SHOP SHOPPING SOCIETY SPLIT STOCK TAX THANK THANKS THIS TICKET TICKETS TOWARDS TRAVEL TRIP TUITION
    WATER WEDDING WEEK WIFI WITH WORK YEAR YOUR
""".split())
_MONTH_WORD = re.compile(_MONTH, re.IGNORECASE)
_MASK = re.compile(r"[X*.]+", re.IGNORECASE)
# How much of a word the bank cut short has to be left for the name to be recognised.
CUT_LETTERS = 3


def _is_the_banks(word: str) -> bool:
    word = word.upper().strip(".")
    return is_way_of_paying(word) or word in _CODES or word.endswith("BANK") or not without_banks([word])


def _is_a_note(word: str) -> bool:
    return word.upper().strip(".") in _NOTES or _MONTH_WORD.fullmatch(word) is not None


def _somebody(words: list[str]) -> str | None:
    """A part of a line that may be a name, without a title and the bank's own words around
    it. None for one that is all the bank's, a reference, or has a word of a note."""
    words = [w for w in words if not any(c.isdigit() for c in w) and not _MASK.fullmatch(w)]
    while words and _is_the_banks(words[0]):
        words = words[1:]
    while words and _is_the_banks(words[-1]):
        words = words[:-1]
    words = without_title(words)
    if not any(_letters(w) > 1 for w in words) or any(_is_the_banks(w) or _is_a_note(w) for w in words):
        return None
    return " ".join(words)


def _letters(word: str) -> int:
    return sum(c.isalpha() for c in word)


def _is_full_name(name: str) -> bool:
    words = name.split()
    # An initial tells nobody apart, and many names begin with the two letters a cut one ends in.
    return sum(_letters(w) > 1 for w in words) > 1 and _letters(words[-1]) >= CUT_LETTERS


def _before_an_account(name: str, line: str) -> bool:
    """Whether a masked account follows right after: what stands there is a note. A name has
    its bank in between ("OMKAR DESAI-HDFC-XXXX1234")."""
    printed = r"\s+".join(map(re.escape, name.split()))
    return re.search(rf"{printed}\s*[/|:,;-]+\s*[X*]{{2,}}\d*(?!\w)", line, re.IGNORECASE) is not None


@lru_cache(maxsize=100_000)
def payee_in_line(raw_description: str | None) -> str | None:
    """Who a line with no payee key is with, when there is no doubt: a full name, and no other
    words that may be the name instead. Takes the line as printed, in its own letters. To be
    wrong here would make one person of many payees, so when in doubt it is None. A person is
    stored by it and found by it, so a line that only mentions them is not theirs."""
    found = {name for words in printed_parts(raw_description) if (name := _somebody(words))}
    if len(found) != 1:
        return None
    [name] = found
    if not _is_full_name(name) or _before_an_account(name, raw_description):
        return None
    # Typed by a person, in a line the bank prints in capitals: a note.
    return None if name.islower() and any(c.isupper() for c in raw_description) else name
