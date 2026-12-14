export async function buildEcommGuruSiteContextBlock(settings) {
  const base = settings.client_blog_url || settings.site_url || "https://www.ecomm-guru.in";
  return `## Client website alignment
- Site: ${base}
- Audience: Indian ecommerce sellers — Amazon, Flipkart, Meesho, D2C, GST, compliance, growth
- Match existing posts: HTML with <figure class="featured-image">, <h2> sections, <figure class="blog-image"> + figcaption, practical India-focused guides
- Internal links: use https://www.ecomm-guru.in URLs only (not ecomm-guru.com)
- Author default: Ecommerce Guru Team`;
}