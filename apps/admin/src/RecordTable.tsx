import { Table, type TableProps } from "antd";
import "./stack-table.css";

/** 常规记录表在窄屏按行排版，保留每个字段的列名和原来的操作。 */
export function RecordTable<T extends object>({ columns, pagination, onChange, ...props }: TableProps<T>) {
  return (
    <div className="record-list">
      <Table<T> className="stack-table" size="middle" tableLayout="fixed" {...props}
        columns={columns?.map(column => ({
          ...column,
          onCell: (item, index) => ({
            className: "record-field",
            ...column.onCell?.(item, index),
            "data-label": typeof column.title === "string" ? column.title : undefined,
          }),
        }))}
        pagination={pagination === false ? false : { hideOnSinglePage: true, showSizeChanger: false, showLessItems: true, ...pagination }}
        onChange={(page, filters, sorter, extra) => {
          if (extra.action === "paginate") window.scrollTo(0, 0);
          onChange?.(page, filters, sorter, extra);
        }}
      />
    </div>
  );
}
