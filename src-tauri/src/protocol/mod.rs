//! Generation Recipes remain editable. The effective model, resolved text and
//! ordered request are separate so a run can be archived without changing its recipe.
pub mod presets;
pub mod prompt;
pub mod request;
pub mod stream;

pub use request::{
    compile_generation_request, compile_generation_request_with_rng, CompiledRequest,
};
pub use stream::{
    decode_msgpack_stream, decode_zip_response, generate_correlation_id, send_generate_http,
    send_generate_http_at, MsgpackStreamDecoder,
};
