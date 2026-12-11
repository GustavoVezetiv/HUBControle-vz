type PageQuery<T> = (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown; count: number | null }>;

// Stable ordering and exact counts prevent silently accepting a truncated result.
export async function allReferencePages<T>(query: PageQuery<T>): Promise<T[]> {
  const rows: T[] = [];
  let expected: number | null = null;
  for (let offset = 0; offset < 200000; offset += 500) {
    const result = await query(offset, offset + 499);
    if (result.error || !result.data || result.count === null || (expected !== null && expected !== result.count)) {
      throw new Error("Não foi possível conferir todas as referências do Hub (ou os dados mudaram durante a consulta).");
    }
    expected = result.count;
    rows.push(...result.data);
    if (rows.length === expected) return rows;
    if (result.data.length !== 500 || rows.length > expected) throw new Error("Referências truncadas; conciliação incompleta.");
  }
  throw new Error("Limite de referências excedido; conciliação incompleta.");
}

export async function paginatedRows<T>(query: PageQuery<T>) {
  try {
    return { data: await allReferencePages(query), error: null };
  } catch (error) {
    return { data: null, error: { message: error instanceof Error ? error.message : "Não foi possível carregar os registros." } };
  }
}
