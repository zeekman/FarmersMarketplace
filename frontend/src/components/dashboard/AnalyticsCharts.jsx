import React from 'react';
import {
  Bar, BarChart, CartesianGrid, Legend, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from 'recharts';

// Loaded with React.lazy so recharts stays out of the main bundle (#1908).

const tick = { fontSize: 11 };

/**
 * `lines`: [{ key, label, color, dashed?, format? }]
 * `format(value, row)` renders the tooltip value.
 */
export function TimeSeriesChart({ data, lines }) {
  const formats = Object.fromEntries(lines.map((l) => [l.key, l.format]));
  return (
    <ResponsiveContainer width="100%" height={220}>
      <LineChart data={data} margin={{ top: 8, right: 8, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" />
        <XAxis dataKey="day" tick={tick} minTickGap={24} />
        <YAxis tick={tick} />
        <Tooltip
          formatter={(value, name, item) => [formats[item.dataKey]?.(value, item.payload) ?? value, name]}
        />
        {lines.length > 1 && <Legend wrapperStyle={{ fontSize: 12 }} />}
        {lines.map((l) => (
          <Line
            key={l.key}
            type="monotone"
            dataKey={l.key}
            name={l.label}
            stroke={l.color}
            strokeWidth={2}
            strokeDasharray={l.dashed ? '5 4' : undefined}
            dot={data.length === 1}
          />
        ))}
      </LineChart>
    </ResponsiveContainer>
  );
}

export function TopProductsChart({ data, label }) {
  return (
    <ResponsiveContainer width="100%" height={Math.max(120, data.length * 44)}>
      <BarChart data={data} layout="vertical" margin={{ top: 8, right: 16, left: 0, bottom: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#e5e5e5" horizontal={false} />
        <XAxis type="number" tick={tick} />
        <YAxis type="category" dataKey="name" width={120} tick={tick} />
        <Tooltip />
        <Bar dataKey="revenue" name={label} fill="#2d6a4f" radius={[0, 4, 4, 0]} />
      </BarChart>
    </ResponsiveContainer>
  );
}
