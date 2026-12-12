import { randomUUID } from 'node:crypto';
import { AppError } from '../utils/app-error.js';
import { withTransaction } from '../utils/transaction.js';

const SORT_SQL = Object.freeze({
  name_asc: 'p.name ASC, p.id ASC',
  name_desc: 'p.name DESC, p.id ASC',
  price_asc: 'minimum_price ASC, p.name ASC',
  price_desc: 'minimum_price DESC, p.name ASC',
  newest: 'p.created_at DESC, p.id DESC',
});

const AVAILABLE_SQL = `EXISTS (
  SELECT 1 FROM inventory_batches stock
  WHERE stock.variant_id = v.id AND stock.status IN ('active', 'near_expiry')
    AND stock.expires_at >= CURRENT_DATE
    AND stock.remaining_quantity > stock.reserved_quantity
)`;

function safeProduct(row) {
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    description: row.description,
    origin: row.origin,
    isActive: row.is_active,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.minimum_price !== undefined
      ? { minimumPricePaise: Number(row.minimum_price) || 0 }
      : {}),
    ...(row.variants ? { variants: row.variants } : {}),
    ...(row.images ? { images: row.images } : {}),
  };
}

function safeVariant(row) {
  const availablePackages = Number(row.available_packages) || 0;
  return {
    id: row.id,
    sku: row.sku,
    grade: row.grade,
    packageWeightGrams: row.package_weight_grams,
    packageLabel: row.package_label,
    pricePaise: Number(row.price_paise),
    isActive: row.is_active,
    availablePackages,
    inStock: availablePackages > 0,
  };
}

function safeImage(row) {
  return {
    id: row.id,
    imagekitFileId: row.imagekit_file_id,
    url: row.url,
    altText: row.alt_text,
    sortOrder: row.sort_order,
  };
}

export class ProductService {
  constructor({ pool, imageKit }) {
    this.pool = pool;
    this.imageKit = imageKit;
  }

  async #list({
    admin,
    page,
    limit,
    q,
    active,
    variantId,
    inStock,
    grade,
    minPricePaise,
    maxPricePaise,
    sort,
  }) {
    const values = [];
    const where = [];
    const add = (value) => {
      values.push(value);
      return `$${values.length}`;
    };

    if (!admin) where.push('p.is_active = TRUE');
    if (admin && active !== undefined) where.push(`p.is_active = ${add(active === 'true')}`);
    if (q) {
      const param = add(`%${q}%`);
      where.push(
        `(p.name ILIKE ${param} OR p.description ILIKE ${param} OR p.origin ILIKE ${param})`,
      );
    }
    const variantPredicates = ['v.product_id = p.id'];
    if (!admin) variantPredicates.push('v.is_active = TRUE');
    if (grade) variantPredicates.push(`v.grade ILIKE ${add(grade)}`);
    if (minPricePaise !== undefined)
      variantPredicates.push(`v.price_paise >= ${add(minPricePaise)}`);
    if (maxPricePaise !== undefined)
      variantPredicates.push(`v.price_paise <= ${add(maxPricePaise)}`);
    if (variantId) variantPredicates.push(`v.id = ${add(variantId)}::uuid`);
    if (grade || minPricePaise !== undefined || maxPricePaise !== undefined || variantId) {
      where.push(
        `EXISTS (SELECT 1 FROM product_variants v WHERE ${variantPredicates.join(' AND ')})`,
      );
    }
    if (inStock !== undefined) {
      const hasStock = `EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id ${admin ? '' : 'AND v.is_active = TRUE'} AND ${AVAILABLE_SQL})`;
      where.push(inStock === 'true' ? hasStock : `NOT ${hasStock}`);
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const countResult = await this.pool.query(
      `SELECT COUNT(*)::int AS total FROM products p ${whereSql}`,
      values,
    );
    const total = countResult.rows[0].total;
    const offset = (page - 1) * limit;
    const listValues = [...values, limit, offset];
    const productsResult = await this.pool.query(
      `SELECT p.id, p.slug, p.name, p.description, p.origin, p.is_active, p.created_at, p.updated_at,
        (SELECT MIN(v2.price_paise) FROM product_variants v2
         WHERE v2.product_id = p.id ${admin ? '' : 'AND v2.is_active = TRUE'}) AS minimum_price
       FROM products p ${whereSql}
       ORDER BY ${SORT_SQL[sort]}
       LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
      listValues,
    );
    const ids = productsResult.rows.map((product) => product.id);
    const [variants, images] = await Promise.all([
      this.#getVariants(ids, admin),
      this.#getImages(ids),
    ]);
    const products = productsResult.rows.map((row) =>
      safeProduct({
        ...row,
        variants: variants.get(row.id) || [],
        images: images.get(row.id) || [],
      }),
    );
    return { products, meta: { page, limit, total, pages: Math.ceil(total / limit) } };
  }

  async listPublic(query) {
    return this.#list({ ...query, admin: false });
  }

  async listAdmin(query) {
    return this.#list({ ...query, admin: true });
  }

  async getBySlug(slug) {
    const result = await this.pool.query(
      `SELECT id, slug, name, description, origin, is_active, created_at, updated_at
       FROM products WHERE slug = $1 AND is_active = TRUE`,
      [slug],
    );
    if (!result.rowCount) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    return this.#withChildren(result.rows[0], false);
  }

  async getAdminProduct(productId) {
    const result = await this.pool.query(
      `SELECT id, slug, name, description, origin, is_active, created_at, updated_at
       FROM products WHERE id = $1`,
      [productId],
    );
    if (!result.rowCount) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    return this.#withChildren(result.rows[0], true);
  }

  async #withChildren(product, admin) {
    const [variants, images] = await Promise.all([
      this.#getVariants([product.id], admin),
      this.#getImages([product.id]),
    ]);
    return safeProduct({
      ...product,
      variants: variants.get(product.id) || [],
      images: images.get(product.id) || [],
    });
  }

  async #getVariants(productIds, admin) {
    const grouped = new Map(productIds.map((id) => [id, []]));
    if (!productIds.length) return grouped;
    const result = await this.pool.query(
      `SELECT v.id, v.product_id, v.sku, v.grade, v.package_weight_grams, v.package_label,
              v.price_paise, v.is_active,
              COALESCE((SELECT SUM(stock.remaining_quantity - stock.reserved_quantity)
                FROM inventory_batches stock
                WHERE stock.variant_id = v.id AND stock.status IN ('active', 'near_expiry')
                  AND stock.expires_at >= CURRENT_DATE
                  AND stock.remaining_quantity > stock.reserved_quantity), 0)::int AS available_packages
       FROM product_variants v
       WHERE v.product_id = ANY($1::uuid[]) ${admin ? '' : 'AND v.is_active = TRUE'}
       ORDER BY v.grade ASC, v.package_weight_grams ASC, v.id ASC`,
      [productIds],
    );
    for (const row of result.rows) grouped.get(row.product_id)?.push(safeVariant(row));
    return grouped;
  }

  async #getImages(productIds) {
    const grouped = new Map(productIds.map((id) => [id, []]));
    if (!productIds.length) return grouped;
    const result = await this.pool.query(
      `SELECT id, product_id, imagekit_file_id, url, alt_text, sort_order
       FROM product_images WHERE product_id = ANY($1::uuid[])
       ORDER BY product_id, sort_order, id`,
      [productIds],
    );
    for (const row of result.rows) grouped.get(row.product_id)?.push(safeImage(row));
    return grouped;
  }

  async createProduct(data) {
    try {
      const result = await this.pool.query(
        `INSERT INTO products (id, name, slug, description, origin, is_active)
         VALUES ($1, $2, $3, $4, $5, $6)
         RETURNING id, slug, name, description, origin, is_active, created_at, updated_at`,
        [
          randomUUID(),
          data.name,
          data.slug,
          data.description ?? null,
          data.origin ?? null,
          data.isActive,
        ],
      );
      return this.#withChildren(result.rows[0], true);
    } catch (error) {
      if (error.code === '23505')
        throw new AppError(409, 'SLUG_EXISTS', 'A product already uses this slug.');
      throw error;
    }
  }

  async updateProduct(productId, patch) {
    const keys = Object.keys(patch);
    const columns = {
      name: 'name',
      slug: 'slug',
      description: 'description',
      origin: 'origin',
      isActive: 'is_active',
    };
    const values = keys.map((key) => patch[key]);
    const assignments = keys.map((key, index) => `${columns[key]} = $${index + 1}`).join(', ');
    values.push(productId);
    try {
      const result = await this.pool.query(
        `UPDATE products SET ${assignments}, updated_at = now() WHERE id = $${values.length}
         RETURNING id, slug, name, description, origin, is_active, created_at, updated_at`,
        values,
      );
      if (!result.rowCount) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
      if (patch.isActive === false) await this.#cleanupProductImages(productId);
      return this.#withChildren(result.rows[0], true);
    } catch (error) {
      if (error.code === '23505')
        throw new AppError(409, 'SLUG_EXISTS', 'A product already uses this slug.');
      throw error;
    }
  }

  async delistProduct(productId) {
    const result = await this.pool.query(
      `UPDATE products SET is_active = FALSE, updated_at = now() WHERE id = $1
       RETURNING id`,
      [productId],
    );
    if (!result.rowCount) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    await this.#cleanupProductImages(productId);
    return { productId, status: 'inactive', imageCleanup: 'completed' };
  }

  async #cleanupProductImages(productId) {
    const result = await this.pool.query(
      'SELECT id, imagekit_file_id FROM product_images WHERE product_id = $1 ORDER BY sort_order, id',
      [productId],
    );
    const failures = [];
    for (const image of result.rows) {
      try {
        await this.imageKit.delete(image.imagekit_file_id);
        await this.pool.query('DELETE FROM product_images WHERE id = $1', [image.id]);
      } catch {
        failures.push(image.id);
      }
    }
    if (failures.length) {
      throw new AppError(
        502,
        'IMAGE_CLEANUP_FAILED',
        'The product is inactive, but some ImageKit assets still need cleanup.',
        { imageIds: failures },
      );
    }
  }

  async createVariant(productId, data) {
    const product = await this.pool.query('SELECT id FROM products WHERE id = $1', [productId]);
    if (!product.rowCount) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    try {
      const result = await this.pool.query(
        `INSERT INTO product_variants
         (id, product_id, sku, grade, package_weight_grams, package_label, price_paise, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id, product_id, sku, grade, package_weight_grams, package_label, price_paise, is_active,
           0::int AS available_packages`,
        [
          randomUUID(),
          productId,
          data.sku,
          data.grade,
          data.packageWeightGrams,
          data.packageLabel ?? null,
          data.pricePaise,
          data.isActive,
        ],
      );
      return safeVariant(result.rows[0]);
    } catch (error) {
      if (error.code === '23505')
        throw new AppError(
          409,
          'SKU_OR_VARIANT_EXISTS',
          'The SKU or grade/package combination already exists.',
        );
      throw error;
    }
  }

  async updateVariant(productId, variantId, patch) {
    const keys = Object.keys(patch);
    const columns = {
      sku: 'sku',
      grade: 'grade',
      packageWeightGrams: 'package_weight_grams',
      packageLabel: 'package_label',
      pricePaise: 'price_paise',
      isActive: 'is_active',
    };
    const values = keys.map((key) => patch[key]);
    const assignments = keys.map((key, index) => `${columns[key]} = $${index + 1}`).join(', ');
    values.push(variantId, productId);
    try {
      const result = await this.pool.query(
        `UPDATE product_variants v SET ${assignments}, updated_at = now()
         WHERE v.id = $${values.length - 1} AND v.product_id = $${values.length}
         RETURNING v.id, v.product_id, v.sku, v.grade, v.package_weight_grams, v.package_label,
           v.price_paise, v.is_active,
           COALESCE((SELECT SUM(b.remaining_quantity - b.reserved_quantity) FROM inventory_batches b
             WHERE b.variant_id = v.id AND b.status IN ('active', 'near_expiry') AND b.expires_at >= CURRENT_DATE
               AND b.remaining_quantity > b.reserved_quantity), 0)::int AS available_packages`,
        values,
      );
      if (!result.rowCount)
        throw new AppError(404, 'VARIANT_NOT_FOUND', 'Product variant was not found.');
      return safeVariant(result.rows[0]);
    } catch (error) {
      if (error.code === '23505')
        throw new AppError(
          409,
          'SKU_OR_VARIANT_EXISTS',
          'The SKU or grade/package combination already exists.',
        );
      throw error;
    }
  }

  async uploadImages(productId, files, altTexts = []) {
    const product = await this.pool.query('SELECT id FROM products WHERE id = $1', [productId]);
    if (!product.rowCount) throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
    const current = await this.pool.query(
      'SELECT COUNT(*)::int AS total FROM product_images WHERE product_id = $1',
      [productId],
    );
    if (current.rows[0].total + files.length > 10) {
      throw new AppError(409, 'IMAGE_LIMIT_EXCEEDED', 'A product can have at most 10 images.');
    }

    const uploaded = [];
    try {
      for (const [index, file] of files.entries()) {
        const remote = await this.imageKit.upload({
          buffer: file.buffer,
          fileName: file.originalname,
          mimeType: file.detectedMime,
          folder: `/products/${productId}`,
        });
        uploaded.push({ ...remote, altText: altTexts[index] || null });
      }
      const created = await withTransaction(this.pool, async (client) => {
        const productLock = await client.query('SELECT id FROM products WHERE id = $1 FOR UPDATE', [
          productId,
        ]);
        if (!productLock.rowCount)
          throw new AppError(404, 'PRODUCT_NOT_FOUND', 'Product was not found.');
        const order = await client.query(
          'SELECT COALESCE(MAX(sort_order), -1)::int AS max_order FROM product_images WHERE product_id = $1',
          [productId],
        );
        const count = await client.query(
          'SELECT COUNT(*)::int AS total FROM product_images WHERE product_id = $1',
          [productId],
        );
        if (count.rows[0].total + uploaded.length > 10) {
          throw new AppError(409, 'IMAGE_LIMIT_EXCEEDED', 'A product can have at most 10 images.');
        }
        const rows = [];
        for (const [index, image] of uploaded.entries()) {
          const result = await client.query(
            `INSERT INTO product_images (id, product_id, imagekit_file_id, url, alt_text, sort_order)
             VALUES ($1, $2, $3, $4, $5, $6)
             RETURNING id, product_id, imagekit_file_id, url, alt_text, sort_order`,
            [
              randomUUID(),
              productId,
              image.fileId,
              image.url,
              image.altText,
              order.rows[0].max_order + index + 1,
            ],
          );
          rows.push(safeImage(result.rows[0]));
        }
        return rows;
      });
      return created;
    } catch (error) {
      await Promise.allSettled(uploaded.map((image) => this.imageKit.delete(image.fileId)));
      throw error;
    }
  }

  async reorderImages(productId, imageList) {
    return withTransaction(this.pool, async (client) => {
      const ids = imageList.map((image) => image.imageId);
      const owned = await client.query(
        'SELECT id FROM product_images WHERE product_id = $1 AND id = ANY($2::uuid[]) FOR UPDATE',
        [productId, ids],
      );
      if (owned.rowCount !== ids.length)
        throw new AppError(404, 'IMAGE_NOT_FOUND', 'One or more product images were not found.');
      for (const image of imageList) {
        await client.query(
          'UPDATE product_images SET sort_order = $1, alt_text = $2 WHERE id = $3 AND product_id = $4',
          [image.sortOrder, image.altText ?? null, image.imageId, productId],
        );
      }
      const updated = await client.query(
        'SELECT id, product_id, imagekit_file_id, url, alt_text, sort_order FROM product_images WHERE product_id = $1 ORDER BY sort_order, id',
        [productId],
      );
      return updated.rows.map(safeImage);
    });
  }

  async deleteImage(productId, imageId) {
    const result = await this.pool.query(
      'SELECT imagekit_file_id FROM product_images WHERE id = $1 AND product_id = $2',
      [imageId, productId],
    );
    if (!result.rowCount)
      throw new AppError(404, 'IMAGE_NOT_FOUND', 'Product image was not found.');
    await this.imageKit.delete(result.rows[0].imagekit_file_id);
    await this.pool.query('DELETE FROM product_images WHERE id = $1 AND product_id = $2', [
      imageId,
      productId,
    ]);
  }
}
