//! The desktop's account groups in a phone bundle: every group (name, colour, emoji icon, folded or
//! not) in the desktop's sidebar order, and which account sits in which, by address (the phone's
//! account ids are its own).
//!
//! Wire shape (`groups` beside `accounts`): `{"list": [{"name", "color"?, "icon"?, "collapsed"?}],
//! "members": [{"email", "group": <index in list>}]}`. The desktop sends the same shape with
//! `group` as the group's name ([`from_desktop`]). Read leniently like the tags: a block of another
//! shape loses the groups, never the import. Small by nature (at most [`MAX_GROUPS`] groups of
//! [`MAX_NAME_CHARS`] characters, one member entry per account), so it needs no fitting: it rides
//! right after the settings, ahead of every block that is cut to fit.
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

/// Desktop's group limit (`settingsStore` `createAccountGroup`).
pub const MAX_GROUPS: usize = 100;
/// Desktop's longest group name (`normalizeGroupName`).
pub const MAX_NAME_CHARS: usize = 40;
/// Longest icon carried: one emoji, ZWJ sequences included.
const MAX_ICON_CHARS: usize = 16;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PhoneGroup {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub color: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub collapsed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PhoneGroupMember {
    pub email: String,
    /// The group's index in [`PhoneGroups::list`].
    pub group: u32,
}

#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct PhoneGroups {
    #[serde(default)]
    pub list: Vec<PhoneGroup>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<PhoneGroupMember>,
}

/// Desktop's `normalizeGroupName`: trimmed, inner runs of white space as one space, at most
/// [`MAX_NAME_CHARS`] characters; blank is no name.
pub fn normalize_name(raw: &str) -> Option<String> {
    let joined = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let clipped: String = joined.chars().take(MAX_NAME_CHARS).collect();
    let name = clipped.trim().to_string();
    (!name.is_empty()).then_some(name)
}

fn icon(v: Option<&Value>) -> Option<String> {
    let s = v?.as_str()?.trim();
    (!s.is_empty() && s.chars().count() <= MAX_ICON_CHARS && !s.chars().any(|c| c.is_ascii_alphanumeric() || c.is_control())).then(|| s.to_string())
}

/// The desktop's groups (`{list: [{name, color, icon, collapsed}], members: [{email, group: name}]}`)
/// as the bundle carries them: names normalized and one per name whatever its case (the first
/// wins), at most [`MAX_GROUPS`], a colour only when it is `#rrggbb`, an icon only when it is
/// a short non-alphanumeric string, a member only when its group is listed (a member whose group
/// the list lacks adds it at the end). `None` when there is no group at all.
pub fn from_desktop(v: Option<&Value>) -> Option<PhoneGroups> {
    let v = v?;
    let mut list: Vec<PhoneGroup> = Vec::new();
    let mut index: HashMap<String, u32> = HashMap::new();
    let add = |list: &mut Vec<PhoneGroup>, index: &mut HashMap<String, u32>, g: PhoneGroup| -> Option<u32> {
        let key = g.name.to_lowercase();
        if let Some(i) = index.get(&key) {
            return Some(*i);
        }
        if list.len() >= MAX_GROUPS {
            return None;
        }
        let i = list.len() as u32;
        index.insert(key, i);
        list.push(g);
        Some(i)
    };
    for g in v.get("list").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let Some(name) = g.get("name").and_then(Value::as_str).and_then(normalize_name) else { continue };
        let color = g.get("color").and_then(Value::as_str).and_then(super::hex_color);
        let collapsed = g.get("collapsed").and_then(Value::as_bool) == Some(true);
        add(&mut list, &mut index, PhoneGroup { name, color, icon: icon(g.get("icon")), collapsed });
    }
    let mut members = Vec::new();
    let mut seen = HashSet::new();
    for m in v.get("members").and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default() {
        let Some(email) = m.get("email").and_then(Value::as_str).map(str::trim).filter(|e| !e.is_empty()) else { continue };
        let Some(name) = m.get("group").and_then(Value::as_str).and_then(normalize_name) else { continue };
        if !seen.insert(email.to_lowercase()) {
            continue;
        }
        let Some(group) = add(&mut list, &mut index, PhoneGroup { name, color: None, icon: None, collapsed: false }) else { continue };
        members.push(PhoneGroupMember { email: email.to_string(), group });
    }
    (!list.is_empty()).then_some(PhoneGroups { list, members })
}

impl PhoneGroups {
    /// Keeps only the members `carried` (lowercased addresses) holds; every group stays, empty
    /// ones too (the desktop keeps them).
    pub fn retain_accounts(&mut self, carried: &HashSet<String>) {
        self.members.retain(|m| carried.contains(&m.email.trim().to_lowercase()));
    }
}
