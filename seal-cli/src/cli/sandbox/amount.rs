//! Amounts are token base units throughout this simulator. Only its fixed
//! fixtures have one share per unit. Live Aave shares require a chain preview.
use super::super::units;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "UPPERCASE")]
pub(super) enum Asset {
    Usdc,
    Usdt,
    Eth,
}

impl Asset {
    pub const ALL: [Self; 3] = [Self::Usdc, Self::Usdt, Self::Eth];

    pub fn symbol(self) -> &'static str {
        match self {
            Self::Usdc => "USDC",
            Self::Usdt => "USDT",
            Self::Eth => "ETH",
        }
    }

    pub fn decimals(self) -> u32 {
        if self == Self::Eth { 18 } else { 6 }
    }

    fn scale(self) -> u64 {
        10u64.pow(self.decimals())
    }

    /// Fixed demo prices match preview/markets.ts. Round each illustrative
    /// fee up to a whole base unit.
    pub fn cents(self, cents: u64) -> u64 {
        let price = if self == Self::Eth { 1620 } else { 1 };
        (self.scale() / 100 * cents).div_ceil(price)
    }

    pub fn parse(self, input: &str) -> Option<u64> {
        u64::try_from(units::parse(input, self.decimals())?).ok()
    }

    pub fn format(self, value: u64) -> String {
        units::format(value.into(), self.decimals())
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Position {
    pub asset: Asset,
    pub aave: bool,
    /// Largest first, as in preview/demo-notes.ts.
    pub notes: Vec<u64>,
}

impl Position {
    pub fn key(&self) -> String {
        format!("{}:{}", self.asset.symbol(), self.mode())
    }

    fn mode(&self) -> &'static str {
        if self.aave { "aave" } else { "idle" }
    }

    pub fn metadata(&self) -> Value {
        json!({"id":self.key(),"symbol":self.asset,"mode":self.mode(),"decimals":self.asset.decimals()})
    }

    pub fn balance(&self) -> u64 {
        self.notes.iter().sum()
    }

    pub fn single(&self) -> u64 {
        self.notes.iter().take(2).sum()
    }

    pub fn spend(&mut self, amount: u64) {
        let mut held = 0;
        let mut count = 0;
        while held < amount {
            held += self.notes[count];
            count += 1;
        }
        self.notes.drain(..count);
        if held > amount {
            self.notes.push(held - amount);
        }
        self.notes.sort_unstable_by(|a, b| b.cmp(a));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_decimals_round_trip_through_the_limit() {
        for asset in Asset::ALL {
            for n in [1, 5, 100, 10_500_000, u64::MAX] {
                assert_eq!(asset.parse(&asset.format(n)).unwrap(), n);
            }
            for input in [
                "",
                ".",
                "1.",
                ".5",
                "-1",
                "+5",
                "5e1",
                "NaN",
                "0",
                "0.0",
                "12 34",
                " 1.5",
                "1,2",
                "1.2.3",
                "9999999999999999999999999999999",
            ] {
                assert!(asset.parse(input).is_none());
            }
        }
        assert_eq!(Asset::Usdc.parse("10.50").unwrap(), 10_500_000);
        assert!(Asset::Usdc.parse("1.0000000").is_none());
        assert_eq!(Asset::Eth.parse("0.000000000000000001").unwrap(), 1);
        assert!(Asset::Eth.parse("18.446744073709551616").is_none());
    }
}
