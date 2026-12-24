//! `tearoff-core`: read one JSON request from stdin, print the JSON reply.
fn main() {
    let mut s = String::new();
    std::io::Read::read_to_string(&mut std::io::stdin(), &mut s).expect("stdin");
    println!("{}", tearoff_core::call(&s));
}
