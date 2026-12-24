-- 0048: 銀行入金 (納金) に入金先の口座を記録する (2026-12-25)
-- 税理士「11/2 現金から $257.50 はどこの通帳へ入れましたか？」への対応。
-- 口座は「ABA (USD)」のような呼び名だけを保存する。口座番号は保存しない。
alter table pos.cash_deposits add column if not exists bank_account text;
