//! Auto-layout of the workflow canvas: a size-aware, left-to-right layered layout (Kahn
//! topological layering, barycenter ordering within a column). Loop children are laid out
//! inside their loop first and the loop is sized to fit; then the top level is laid out.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::js::collate::locale_compare;
use crate::js::number::{js_max, js_round};

/// A node as layout reads it. `width` and `height` are its effective size (explicit,
/// measured or default, clamped to the type's minimum), worked out by the caller.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutNode {
    pub id: String,
    #[serde(rename = "type", default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub parent_id: Option<String>,
    #[serde(default)]
    pub y: Option<f64>,
    #[serde(default)]
    pub width: Option<f64>,
    #[serde(default)]
    pub height: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LayoutEdge {
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub target: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LayoutOptions {
    pub start_x: Option<f64>,
    pub start_y: Option<f64>,
    pub horizontal_gap: Option<f64>,
    pub vertical_gap: Option<f64>,
    pub column_gap: Option<f64>,
}

/// Space kept around a loop's children, and the loop's minimum size.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopFrame {
    pub top: f64,
    pub right: f64,
    pub bottom: f64,
    pub left: f64,
    pub min_width: f64,
    pub min_height: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// What changes for a node: its position, and for a loop its size. Absent parts keep the
/// node's own values.
#[derive(Debug, Clone, Copy, Default, PartialEq, Serialize)]
pub struct NodeUpdate {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub position: Option<Point>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<f64>,
}

fn size_of(node: &LayoutNode) -> (f64, f64) {
    (
        node.width.unwrap_or(f64::NAN),
        node.height.unwrap_or(f64::NAN),
    )
}

/// One update per node, in order (`None`: unchanged).
#[must_use]
pub fn auto_layout(
    nodes: &[LayoutNode],
    edges: &[LayoutEdge],
    options: LayoutOptions,
    frame: LoopFrame,
) -> Vec<Option<NodeUpdate>> {
    if nodes.is_empty() {
        return Vec::new();
    }
    let index_of: HashMap<&str, usize> = nodes
        .iter()
        .enumerate()
        .map(|(i, n)| (n.id.as_str(), i))
        .collect();
    let is_child = |n: &LayoutNode| {
        n.parent_id
            .as_deref()
            .is_some_and(|p| !p.is_empty() && index_of.contains_key(p))
    };
    let mut updates: Vec<Option<NodeUpdate>> = vec![None; nodes.len()];

    // 1. Each loop's children inside its body; the loop sized to fit them.
    for (loop_index, loop_node) in nodes.iter().enumerate() {
        if loop_node.kind.as_deref() != Some("loop") {
            continue;
        }
        let children: Vec<(usize, (f64, f64))> = nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.parent_id.as_deref() == Some(loop_node.id.as_str()))
            .map(|(i, n)| (i, size_of(n)))
            .collect();
        if children.is_empty() {
            continue;
        }
        let inner = LayoutOptions {
            start_x: Some(frame.left),
            start_y: Some(frame.top),
            ..options
        };
        let positions = layout_layer(nodes, &children, edges, inner);
        let (mut max_x, mut max_y) = (0.0_f64, 0.0_f64);
        for (&(child, (width, height)), position) in children.iter().zip(&positions) {
            max_x = js_max(max_x, position.x + width);
            max_y = js_max(max_y, position.y + height);
            updates[child] = Some(NodeUpdate {
                position: Some(*position),
                width: None,
                height: None,
            });
        }
        updates[loop_index] = Some(NodeUpdate {
            position: None,
            width: Some(js_max(frame.min_width, (max_x + frame.right).ceil())),
            height: Some(js_max(frame.min_height, (max_y + frame.bottom).ceil())),
        });
    }

    // 2. The top level, with loops at their new size.
    let top: Vec<(usize, (f64, f64))> = nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| !is_child(n))
        .map(|(i, n)| {
            let update = updates[i].unwrap_or_default();
            let (width, height) = size_of(n);
            (
                i,
                (
                    update.width.unwrap_or(width),
                    update.height.unwrap_or(height),
                ),
            )
        })
        .collect();
    let positions = layout_layer(nodes, &top, edges, options);
    for (&(index, _), position) in top.iter().zip(&positions) {
        let previous = updates[index].unwrap_or_default();
        updates[index] = Some(NodeUpdate {
            position: Some(*position),
            ..previous
        });
    }
    updates
}

/// Positions for one level (`members`: node index and size), in `members` order.
fn layout_layer(
    nodes: &[LayoutNode],
    members: &[(usize, (f64, f64))],
    edges: &[LayoutEdge],
    options: LayoutOptions,
) -> Vec<Point> {
    let start_x = options.start_x.unwrap_or(80.0);
    let start_y = options.start_y.unwrap_or(100.0);
    let horizontal_gap = options.horizontal_gap.unwrap_or(84.0);
    let vertical_gap = options.vertical_gap.unwrap_or(52.0);

    // Members by id (a repeated id resolves to its last member, like a `Map`).
    let slot: HashMap<&str, usize> = members
        .iter()
        .enumerate()
        .map(|(m, &(i, _))| (nodes[i].id.as_str(), m))
        .collect();
    let count = members.len();
    let mut incoming: Vec<Vec<usize>> = vec![Vec::new(); count];
    let mut outgoing: Vec<Vec<usize>> = vec![Vec::new(); count];
    let mut in_degree = vec![0_usize; count];
    for edge in edges {
        let (Some(source), Some(target)) = (edge.source.as_deref(), edge.target.as_deref()) else {
            continue;
        };
        let (Some(&s), Some(&t)) = (slot.get(source), slot.get(target)) else {
            continue;
        };
        if source == target {
            continue;
        }
        outgoing[s].push(t);
        incoming[t].push(s);
        in_degree[t] += 1;
    }
    let canonical = |m: usize| slot[nodes[members[m].0].id.as_str()];

    // Column = longest path from a root; nodes left unplaced (cycles) go to column 0.
    let mut layer: Vec<Option<usize>> = vec![None; count];
    let mut queue = std::collections::VecDeque::new();
    for m in 0..count {
        let c = canonical(m);
        if in_degree[c] == 0 {
            layer[c] = Some(0);
            queue.push_back(c);
        }
    }
    let mut remaining = in_degree.clone();
    while let Some(current) = queue.pop_front() {
        let current_layer = layer[current].unwrap_or(0);
        for &next in &outgoing[current] {
            layer[next] = Some(layer[next].unwrap_or(0).max(current_layer + 1));
            let degree = remaining[next].max(1) - 1;
            remaining[next] = degree;
            if degree == 0 {
                queue.push_back(next);
            }
        }
    }

    let mut columns: Vec<(usize, Vec<usize>)> = Vec::new();
    for m in 0..count {
        let column = layer[canonical(m)].unwrap_or(0);
        match columns.iter_mut().find(|(c, _)| *c == column) {
            Some((_, list)) => list.push(m),
            None => columns.push((column, vec![m])),
        }
    }
    columns.sort_by_key(|(c, _)| *c);

    // Order each column by the mean row of its parents (own y when it has none).
    let mut row: Vec<Option<usize>> = vec![None; count];
    for (_, column) in &mut columns {
        let key = |m: usize| -> f64 {
            let parents = &incoming[canonical(m)];
            let mean = if parents.is_empty() {
                nodes[members[m].0].y.unwrap_or(f64::NAN)
            } else {
                #[allow(clippy::cast_precision_loss)]
                let total: f64 = parents.iter().map(|&p| row[p].unwrap_or(0) as f64).sum();
                #[allow(clippy::cast_precision_loss)]
                let len = parents.len() as f64;
                total / len
            };
            if mean == 0.0 {
                0.0
            } else {
                mean
            }
        };
        let keys: HashMap<usize, f64> = column.iter().map(|&m| (m, key(m))).collect();
        column.sort_by(|&a, &b| {
            keys[&a]
                .total_cmp(&keys[&b])
                .then_with(|| locale_compare(&nodes[members[a].0].id, &nodes[members[b].0].id))
        });
        for (index, &m) in column.iter().enumerate() {
            row[canonical(m)] = Some(index);
        }
    }

    let heights: Vec<f64> = columns
        .iter()
        .map(|(_, column)| {
            #[allow(clippy::cast_precision_loss)]
            let gaps = column.len().saturating_sub(1) as f64 * vertical_gap;
            column.iter().map(|&m| members[m].1 .1).sum::<f64>() + gaps
        })
        .collect();
    let tallest = heights
        .iter()
        .fold(0.0_f64, |max, &h| if h > max { h } else { max });

    let mut positions = vec![Point { x: 0.0, y: 0.0 }; count];
    let mut cursor_x = start_x;
    for ((_, column), &height) in columns.iter().zip(&heights) {
        let widest = column
            .iter()
            .fold(240.0, |w, &m| js_max(w, members[m].1 .0));
        let mut cursor_y = start_y + (tallest - height) / 2.0;
        for &m in column {
            positions[m] = Point {
                x: js_round(cursor_x),
                y: js_round(cursor_y),
            };
            cursor_y += members[m].1 .1 + vertical_gap;
        }
        cursor_x += match options.column_gap {
            Some(gap) => js_max(gap, widest + horizontal_gap),
            None => widest + horizontal_gap,
        };
    }
    positions
}
