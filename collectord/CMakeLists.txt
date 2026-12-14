file(GLOB_RECURSE COLLECTORD_SRC_FILES
    "${CMAKE_CURRENT_SOURCE_DIR}/*.cpp"
)

add_executable(pz-collectord ${COLLECTORD_SRC_FILES})

target_include_directories(pz-collectord PRIVATE
    ${CMAKE_CURRENT_SOURCE_DIR}
)

target_link_libraries(pz-collectord PRIVATE
    pz-shared
    spdlog::spdlog
    OpenSSL::SSL
    OpenSSL::Crypto
    Boost::boost
    Threads::Threads
)
